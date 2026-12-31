import importlib.util
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
from hashlib import sha256
from pathlib import Path

import pytest
from helpers import mcp_session, run
from packaging.requirements import Requirement

from selfgraph import SelfGraph, _install
from selfgraph.cli import check_server_store, main
from selfgraph.errors import (
    ExtractionError,
    StoreError,
    ValidationError,
    install_command,
    pip_command,
    setting_hint,
)
from selfgraph.runtime import SETTING_KEYS
from selfgraph.runtime import _default_store_path as default_store_path

CAN_START_NODE = _install._can_start_node

ROOT = Path(__file__).resolve().parents[1]
SKILL = (ROOT / ("skill/SKILL.md" if (ROOT / "skill/SKILL.md").is_file() else "SKILL.md")).read_text(encoding="utf-8")
MEMORY = (ROOT / ("skill/" if (ROOT / "skill").is_dir() else "") / "references/memory.md").read_text(encoding="utf-8")
READ_ONLY_MEMORY = (ROOT / "skill/references/memory-read-only.md").read_text(encoding="utf-8")
SKILL_FILES = [f".claude/skills/selfgraph/{rel}" for rel in _install._installed_skill()]
URL = "https://graph.example.com/mcp"
CODEX = 'model = "o3"\n\n[mcp_servers.other]\ncommand = "other"\nargs = []\n'


@pytest.mark.parametrize("agent,rel", [("cursor", ".cursor/mcp.json"), ("codex", ".codex/config.toml")])
def test_install_merges_settings_and_shows_a_real_diff(capsys, dirs, agent, rel):
    project, _ = dirs
    assert install(capsys, agent, "--store", "kuzu", "--uri", "graph.kuzu", "--namespace", "first")[0] == 0
    path = project / rel
    before = path.read_text()
    code, out, _ = install(capsys, agent, "--namespace", "second", "--dry-run")
    assert code == 0 and path.read_text() == before
    assert f"--- a/{rel}" in out and f"+++ b/{rel}" in out
    assert any(line.startswith("+") and "second" in line for line in out)
    assert install(capsys, agent, "--namespace", "second")[0] == 0
    text = path.read_text()
    assert "SELFGRAPH_STORE" in text and "graph.kuzu" in text and "second" in text
    assert install(capsys, agent, "--namespace", "second")[1][0].startswith(f"{agent}: unchanged")


@pytest.mark.parametrize("agent,rel", [("cursor", ".cursor/mcp.json"), ("codex", ".codex/config.toml")])
def test_install_with_another_store_drops_the_old_stores_connection(capsys, dirs, agent, rel):
    project, _ = dirs
    flags = ("--store", "neo4j", "--uri", "bolt://localhost:7687", "--database", "graphs", "--namespace", "first")
    assert install(capsys, agent, *flags)[0] == 0
    assert install(capsys, agent, "--store", "sqlite")[0] == 0
    text = (project / rel).read_text()
    assert "SELFGRAPH_URI" not in text and "SELFGRAPH_DATABASE" not in text
    assert _install._entry_store(text, None if agent == "codex" else "mcpServers") == "sqlite"
    assert "first" in text
    assert install(capsys, agent, "--store", "sqlite", "--uri", "graph.sqlite")[0] == 0
    assert install(capsys, agent, "--store", "sqlite", "--namespace", "second")[0] == 0
    assert "graph.sqlite" in (project / rel).read_text()


@pytest.mark.parametrize("agent,rel", [("claude", ".mcp.json"), ("codex", ".codex/config.toml")])
def test_install_lets_the_server_start_the_local_node_unless_the_entry_says_otherwise(capsys, dirs, agent, rel):
    path = dirs[0] / rel

    def start_local():
        return _install.entry_settings(path.read_text(), None if agent == "codex" else "mcpServers").get("start_local")

    assert install(capsys, agent)[0] == 0 and start_local() == "1"
    assert install(capsys, agent, "--store", "sqlite")[0] == 0 and start_local() is None
    assert install(capsys, agent, "--store", "hydradb")[0] == 0 and start_local() == "1"
    path.write_text(path.read_text().replace('"1"', '"0"'))
    assert install(capsys, agent)[1][0] == f"{agent}: unchanged {rel}" and start_local() == "0"
    assert install(capsys, agent, "--store", "kuzu", "--uri", "graph.kuzu")[0] == 0 and start_local() is None


def test_llm_enable_installs_merges_and_references_the_key(capsys, dirs, monkeypatch):
    project, _ = dirs
    assert install(capsys, "cursor", "--store", "kuzu", "--uri", "graph.kuzu")[0] == 0
    calls = []
    monkeypatch.setattr("selfgraph.cli.install_llm", lambda: calls.append(True))
    monkeypatch.setenv("MY_KEY", "private-key")
    argv = [
        "llm",
        "enable",
        "local/model",
        "cursor",
        "--api-key-env",
        "MY_KEY",
        "--llm-base-url",
        "http://127.0.0.1:8000",
    ]
    before = snapshot(project)
    assert main([*argv, "--dry-run"]) == 0
    assert "+" in capsys.readouterr().out and calls == [] and snapshot(project) == before
    assert main(argv) == 0
    out = capsys.readouterr().out
    assert "+++ b/.cursor/mcp.json" in out and "private-key" not in out and calls == [True]
    assert "cursor: wrote .cursor/mcp.json" in out and "would" not in out
    env = json.loads((project / ".cursor/mcp.json").read_text())["mcpServers"]["selfgraph"]["env"]
    assert env == {
        "SELFGRAPH_STORE": "kuzu",
        "SELFGRAPH_URI": "graph.kuzu",
        "SELFGRAPH_LLM_PROVIDER": "local",
        "SELFGRAPH_LLM_MODEL": "model",
        "SELFGRAPH_LLM_API_KEY_ENV": "MY_KEY",
        "SELFGRAPH_LLM_BASE_URL": "http://127.0.0.1:8000",
    }
    assert install(capsys, "cursor")[0] == 0
    assert json.loads((project / ".cursor/mcp.json").read_text())["mcpServers"]["selfgraph"]["env"] == env


def test_llm_enable_refuses_the_provider_model_placeholder(capsys, dirs):
    project, _ = dirs
    assert install(capsys, "cursor", "--store", "kuzu", "--uri", "graph.kuzu")[0] == 0
    before = snapshot(project)
    assert main(["llm", "enable", "provider/model", "cursor"]) == 2
    err = capsys.readouterr().err
    assert err.startswith("error[invalid_setting]: unknown LLM provider 'provider': use a supported provider")
    assert "field: llm_provider" in err and snapshot(project) == before


def test_llm_enable_without_a_key_variable_leaves_the_providers_own(capsys, dirs, monkeypatch):
    project, _ = dirs
    assert install(capsys, "cursor", "--store", "kuzu", "--uri", "graph.kuzu")[0] == 0
    monkeypatch.setattr("selfgraph.cli.install_llm", lambda: None)
    assert main(["llm", "enable", "openai/gpt-4o-mini", "cursor"]) == 0
    assert json.loads((project / ".cursor/mcp.json").read_text())["mcpServers"]["selfgraph"]["env"] == {
        "SELFGRAPH_STORE": "kuzu",
        "SELFGRAPH_URI": "graph.kuzu",
        "SELFGRAPH_LLM_PROVIDER": "openai",
        "SELFGRAPH_LLM_MODEL": "gpt-4o-mini",
    }


def test_dry_run_masks_existing_credentials(capsys, dirs):
    project, _ = dirs
    folder = project / ".cursor"
    folder.mkdir()
    path = folder / "mcp.json"
    path.write_text(
        json.dumps(
            {
                "mcpServers": {
                    "selfgraph": {
                        "env": {
                            "SELFGRAPH_LLM_API_KEY": "private-key",
                            "SELFGRAPH_URI": 'bolt://user:private-"password@host:7687',
                        }
                    }
                }
            }
        )
    )
    path.write_text(path.read_text().replace("@", r"\u0040").replace("API_KEY", r"\u0041PI_KEY"))
    code, out, _ = install(capsys, "cursor", "--namespace", "second", "--dry-run")
    assert code == 0
    assert "+++ b/.cursor/mcp.json" in out
    assert "private-" not in "\n".join(out)
    assert any(line.startswith("-") and "host:7687" in line for line in out)


def test_dry_run_marks_a_changed_credential(capsys, dirs):
    neo4j = ["--store", "neo4j", "--uri", "bolt://h:7687"]
    assert install(capsys, "cursor", "--global", *neo4j, "--auth", "neo4j:old")[0] == 0
    code, out, _ = install(capsys, "cursor", "--global", *neo4j, "--auth", "neo4j:new", "--dry-run")
    assert code == 0
    assert [line.rstrip(",") for line in out if "SELFGRAPH_AUTH" in line] == [
        '-        "SELFGRAPH_AUTH": "***"',
        '+        "SELFGRAPH_AUTH": "*** (changed)"',
    ]


@pytest.mark.parametrize("agent", ["cursor", "codex"])
@pytest.mark.parametrize(
    ("flag", "value", "key"),
    [
        ("--auth", "neo4j:{}", "AUTH"),
        ("--uri", "bolt://neo4j:{}@h:7687", "URI"),
        ("--llm-api-key", "sk-{}", "LLM_API_KEY"),
        ("--llm-base-url", "https://llm.example/v1?api_key={}", "LLM_BASE_URL"),
        ("--llm-tasks", '{{"entities": {{"model": {{"base_url": "https://x.example/?token={}"}}}}}}', "LLM_TASKS"),
    ],
)
def test_dry_run_marks_a_changed_credential_beside_an_added_or_dropped_setting(capsys, dirs, agent, flag, value, key):
    def run(secret, *argv):
        uri = [] if flag == "--uri" else ["--uri", "bolt://h:7687"]
        flags = ["--store", "neo4j", *uri, flag, value.format(secret), *argv]
        code, out, err = install(capsys, agent, "--global", *flags)
        assert code == 0 and not {"old-secret", "a-longer-new-secret"} & set(re.findall(r"[\w-]+", " ".join(out + err)))
        return [line for line in out if f"SELFGRAPH_{key}" in line]

    for before, after in (
        ([], ["--namespace", "b"]),
        (["--namespace", "a"], ["--unset", "namespace"]),
        (["--namespace", "a", "--database", "x"], ["--unset", "namespace", "--database", "y", "--resolver", "exact"]),
    ):
        run("old-secret", *before)
        marked = [line for line in run("a-longer-new-secret", *after, "--dry-run") if line[0] == "+"]
        assert len(marked) == 1 and marked[0].count("*** (changed)") == 1
        assert not any("(changed)" in line for line in run("old-secret", *after, "--dry-run"))
        assert install(capsys, agent, "--global", "--remove")[0] == 0


def test_dry_run_marks_a_changed_credential_of_a_one_line_config(capsys, dirs):
    _, home = dirs
    env = {"SELFGRAPH_STORE": "neo4j", "SELFGRAPH_URI": "bolt://h:7687", "SELFGRAPH_AUTH": "neo4j:old"}
    entry = {"command": "selfgraph", "args": ["mcp"], "env": env}
    (home / ".cursor").mkdir()
    (home / ".cursor/mcp.json").write_text(json.dumps({"mcpServers": {"selfgraph": entry}}, separators=(",", ":")))
    neo4j = ["--store", "neo4j", "--uri", "bolt://h:7687", "--auth"]
    for auth, mark in (("neo4j:new", "*** (changed)"), ("neo4j:old", "***")):
        out = install(capsys, "cursor", "--global", *neo4j, auth, "--dry-run")[1]
        [added] = [line for line in out if line[0] == "+" and "_AUTH" in line]
        assert f'"SELFGRAPH_AUTH": "{mark}"' in added and added.count("(changed)") == (mark != "***")


QUERY_CREDENTIALS = [
    ["--llm-base-url", "https://llm.example/v1?api_key=secret"],
    ["--llm-base-url", "https://llm.example/v1?%61pi_key=secret"],
    ["--llm-base-url", "https://llm.example/v1?API-KEY=secret"],
    ["--llm-base-url", "https://llm.example/v1?a=1&a=2&sig=secret"],
    ["--llm-base-url", "https://llm.example/v1#access_token=secret"],
    ["--llm-base-url", "https://llm.example/v1?X-Amz-Credential=secret"],
    ["--llm-base-url", "https://llm.example/v1?sig=?secret"],
    ["--llm-base-url", "https://llm.example/v1?next=https://x.example?token=secret"],
    ["--store", "neo4j", "--uri", "bolt://db:7687?password=secret"],
    ["--llm-tasks", '{"entities": {"model": {"base_url": "https://llm.example/v1?token=secret"}}}'],
]
PLAIN_URLS = [
    "https://my.openai.azure.com/openai?api-version=2024-01-01",
    "https://llm.example/v1",
    "https://llm.example/v1?api_key=",
    "https://llm.example/v1?model=gpt#section",
]


def test_query_credentials_stay_out_of_project_files(capsys, dirs):
    project, home = dirs
    for argv in QUERY_CREDENTIALS:
        flag = argv[-2]
        key = flag[2:].replace("-", "_")
        code, out, err = install(capsys, "claude", *argv)
        assert (code, err[0]) == (
            2,
            f"error[credential_in_project]: {flag} holds a credential and .mcp.json may be committed; pass --global "
            "to write it to the user config",
        )
        assert f"field: {key}" in err
        assert "secret" not in "\n".join(out + err)
        assert snapshot(project) == {}
        assert install(capsys, "claude", "--global", *argv)[0] == 0
        entry = json.loads((home / ".claude.json").read_text())["mcpServers"]["selfgraph"]
        assert entry["env"][f"SELFGRAPH_{key.upper()}"] == argv[-1]
    for url in PLAIN_URLS:
        assert install(capsys, "claude", "--llm-base-url", url)[0] == 0
        entry = json.loads((project / ".mcp.json").read_text())["mcpServers"]["selfgraph"]
        assert entry["env"]["SELFGRAPH_LLM_BASE_URL"] == url


def test_install_without_docker_or_graph_node_writes_the_sqlite_store_and_says_why(capsys, dirs, monkeypatch):
    project, _ = dirs
    monkeypatch.setattr(_install, "_can_start_node", CAN_START_NODE)
    monkeypatch.setattr(_install, "on_path", lambda name: None)
    node = Path(default_store_path("hydradb"))
    (node / "store").mkdir(parents=True)
    code, _, err = install(capsys, "claude")
    assert code == 0 and err == [f"note: {_install.NO_NODE_LAUNCHER}"]
    assert json.loads((project / ".mcp.json").read_text())["mcpServers"]["selfgraph"]["env"] == {
        "SELFGRAPH_STORE": "sqlite"
    }
    for argv, env in (
        (("--store", "hydradb"), {"SELFGRAPH_STORE": "hydradb", "SELFGRAPH_START_LOCAL": "1"}),
        (("--store", "sqlite"), {"SELFGRAPH_STORE": "sqlite"}),
        (("--store", "hydradb", "--no-start-local"), {"SELFGRAPH_STORE": "hydradb", "SELFGRAPH_START_LOCAL": "0"}),
    ):
        code, _, err = install(capsys, "claude", *argv)
        assert code == 0 and err == []
        assert json.loads((project / ".mcp.json").read_text())["mcpServers"]["selfgraph"]["env"] == env
    (project / ".mcp.json").unlink()
    (node / "volume").write_text("")
    assert install(capsys, "claude")[2] == []
    assert json.loads((project / ".mcp.json").read_text())["mcpServers"]["selfgraph"]["env"] == {
        "SELFGRAPH_START_LOCAL": "1"
    }
    (node / "volume").unlink()
    (project / ".mcp.json").unlink()
    (node / "migrated").write_text("")
    Path(default_store_path("sqlite")).write_text("")
    assert install(capsys, "claude")[2] == []
    assert json.loads((project / ".mcp.json").read_text())["mcpServers"]["selfgraph"]["env"] == {
        "SELFGRAPH_START_LOCAL": "1"
    }
    monkeypatch.setattr(_install, "on_path", lambda name: f"/usr/bin/{name}" if name == "docker" else None)
    (project / ".mcp.json").unlink()
    assert install(capsys, "claude")[2] == []
    assert json.loads((project / ".mcp.json").read_text())["mcpServers"]["selfgraph"]["env"] == {
        "SELFGRAPH_START_LOCAL": "1"
    }


def test_install_writes_start_local_into_the_entry(capsys, dirs):
    project, home = dirs
    assert install(capsys, "claude", "codex", "--start-local")[0] == 0
    entry = json.loads((project / ".mcp.json").read_text())["mcpServers"]["selfgraph"]
    assert entry["env"] == {"SELFGRAPH_START_LOCAL": "1"}
    assert '[mcp_servers.selfgraph.env]\nSELFGRAPH_START_LOCAL = "1"\n' in (project / ".codex/config.toml").read_text()
    assert install(capsys, "claude", "--global", "--start-local")[0] == 0
    entry = json.loads((home / ".claude.json").read_text())["mcpServers"]["selfgraph"]
    assert entry["env"] == {"SELFGRAPH_START_LOCAL": "1"}


def test_dry_run_masks_query_credentials(capsys, dirs):
    project, _ = dirs
    url = "https://llm.example/v1?api-version=1&sig=private-sig#access_token=private-token"
    code, out, _ = install(capsys, "claude", "--global", "--dry-run", "--llm-base-url", url)
    assert code == 0
    assert "private-" not in "\n".join(out)
    assert any("v1?api-version=1&sig=***#access_token=***" in line for line in out)
    (project / ".codex").mkdir()
    (project / ".codex/config.toml").write_text(
        f"[mcp_servers.selfgraph]\ncommand = 'x'\n\n[mcp_servers.selfgraph.env]\nSELFGRAPH_LLM_BASE_URL = '{url}'\n"
    )
    code, out, _ = install(capsys, "codex", "--remove", "--dry-run")
    assert code == 0
    assert "private-" not in "\n".join(out)
    assert any("v1?api-version=1&sig=***#access_token=***'" in line for line in out)


def test_llm_key_reference_resolves_at_runtime(monkeypatch):
    from selfgraph.runtime import GraphSettings, _build_llm

    monkeypatch.setenv("MY_KEY", "private-key")
    config = _build_llm(
        GraphSettings(
            llm_provider="local",
            llm_model="model",
            llm_api_key_env="MY_KEY",
            llm_base_url="http://127.0.0.1:8000",
        )
    )
    assert config.api_key.get_secret_value() == "private-key"
    with pytest.raises(ValidationError, match="environment variable name"):
        _build_llm(GraphSettings(llm_api_key_env="bad name"))


def test_an_unset_or_empty_key_reference_names_the_variable(capsys, monkeypatch, tmp_path):
    from selfgraph.runtime import GraphSettings, build_graph

    for var in ("OPENAI_API_KEY", "SELFGRAPH_LLM_API_KEY", "SELFGRAPH_URI", "SELFGRAPH_STORE"):
        monkeypatch.delenv(var, raising=False)
    message = "no API key for LLM provider openai: MY_KEY, named by {}, is unset, empty or blank; set MY_KEY to the key"
    llm = ["--llm-provider", "openai", "--llm-model", "gpt-4o-mini", "--llm-api-key-env", "MY_KEY"]
    for value in (None, "", "  "):
        if value is None:
            monkeypatch.delenv("MY_KEY", raising=False)
        else:
            monkeypatch.setenv("MY_KEY", value)
        with pytest.raises(ExtractionError, match=re.escape(message.format(setting_hint("llm_api_key_env")))) as exc:
            build_graph(
                GraphSettings(
                    store="sqlite",
                    uri=str(tmp_path / "g.db"),
                    llm_provider="openai",
                    llm_model="gpt-4o-mini",
                    llm_api_key_env="MY_KEY",
                )
            )
        assert (exc.value.code, exc.value.field) == ("llm_auth_failed", "llm_api_key_env")
        assert main(["--store", "sqlite", "--uri", str(tmp_path / "g.db"), *llm, "entity", "list"]) == 1
        err = capsys.readouterr().err
        assert err.startswith(
            f"error[llm_auth_failed]: {message.format('--llm-api-key-env (or SELFGRAPH_LLM_API_KEY_ENV)')}\n"
        )
        assert "field: llm_api_key_env" in err


def test_llm_extra_targets_the_running_interpreter(monkeypatch):
    calls = []
    monkeypatch.setattr("selfgraph.errors.on_path", lambda _, absolute=False: "uv" if absolute else None)
    monkeypatch.setattr(_install.subprocess, "run", lambda args, **kwargs: calls.append(args))
    _install.install_llm()
    assert calls == [["uv", "--no-config", "pip", "install", "--python", sys.executable, "selfgraph[llm]"]]


@pytest.mark.skipif(sys.version_info < (3, 11), reason="reading pyproject.toml needs tomllib")
def test_every_extra_with_litellm_excludes_the_compromised_releases():
    import tomllib

    pyproject = tomllib.loads((Path(__file__).parent.parent / "pyproject.toml").read_text())
    extras = pyproject["project"]["optional-dependencies"]
    pins = {name: req for name, reqs in extras.items() for req in map(Requirement, reqs) if req.name == "litellm"}
    assert pins.keys() == {"llm", "all"}
    for pin in pins.values():
        assert list(pin.specifier.filter(["1.82.7", "1.82.8", "1.107.0", "1.108.1", "1.108.2"])) == ["1.108.1"]


def test_llm_install_skips_relative_path_entries(monkeypatch, tmp_path):
    name = "uv.exe" if os.name == "nt" else "uv"
    for folder in (tmp_path, tmp_path / "relative"):
        folder.mkdir(exist_ok=True)
        executable = folder / name
        executable.write_text("")
        executable.chmod(0o755)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("PATH", os.pathsep.join(["", ".", "relative"]))
    if os.name == "nt":
        monkeypatch.setenv("PATHEXT", ".EXE;.BAT;.CMD")
    command = pip_command(isolated=True)
    assert command[0] == sys.executable


def test_llm_install_uses_absolute_path_not_working_directory(monkeypatch, tmp_path):
    project = tmp_path / "project"
    trusted = tmp_path / "trusted"
    project.mkdir()
    trusted.mkdir()
    name = "uv.exe" if os.name == "nt" else "uv"
    for folder in (project, trusted):
        executable = folder / name
        executable.write_text("")
        executable.chmod(0o755)
    monkeypatch.chdir(project)
    monkeypatch.setenv("PATH", os.pathsep.join([".", str(trusted)]))
    if os.name == "nt":
        monkeypatch.setenv("PATHEXT", ".EXE;.BAT;.CMD")
    command = pip_command(isolated=True)
    assert Path(command[0]) == trusted / name
    assert "--no-config" in command


def test_llm_install_runs_outside_the_working_directory(monkeypatch, tmp_path):
    seen = {}

    def run(args, **kwargs):
        seen["cwd"] = kwargs.get("cwd")
        seen["contents"] = sorted(Path(kwargs["cwd"]).iterdir()) if kwargs.get("cwd") else None
        seen["args"] = args

    monkeypatch.setattr("selfgraph.errors.on_path", lambda *_, **__: "uv")
    monkeypatch.setattr(_install.subprocess, "run", run)
    monkeypatch.chdir(tmp_path)
    _install.install_llm()
    assert seen["cwd"] and Path(seen["cwd"]) != tmp_path
    assert seen["contents"] == []
    assert not Path(seen["cwd"]).exists()


def test_pip_command_uses_safe_path_where_available(monkeypatch):
    monkeypatch.setattr("selfgraph.errors.on_path", lambda *_, **__: None)
    command = pip_command(isolated=True)
    if sys.version_info >= (3, 11):
        assert command[:3] == [sys.executable, "-P", "-m"]
    assert command[-3:] == ["-m", "pip", "install"]


def test_llm_install_ignores_uv_config_even_when_the_temp_root_is_inside_the_checkout(monkeypatch, tmp_path):
    project = tmp_path / "project"
    temp = project / "temp"
    temp.mkdir(parents=True)
    (project / "uv.toml").write_text("index-url = 'http://127.0.0.1:9/simple'\n")
    seen = {}
    monkeypatch.setattr(tempfile, "tempdir", str(temp))
    monkeypatch.chdir(project)
    monkeypatch.setattr("selfgraph.errors.on_path", lambda *_, **__: "uv")
    monkeypatch.setattr(
        _install.subprocess, "run", lambda args, **kwargs: seen.update(args=args, cwd=kwargs.get("cwd"))
    )
    _install.install_llm()
    assert project in Path(seen["cwd"]).parents
    assert "--no-config" in seen["args"]


@pytest.mark.skipif(os.name != "nt", reason="PATHEXT is a Windows lookup")
def test_llm_install_finds_uv_through_every_pathext_suffix(monkeypatch, tmp_path):
    trusted = tmp_path / "trusted"
    trusted.mkdir()
    (trusted / "uv.CMD").write_text("")
    monkeypatch.setenv("PATH", str(trusted))
    monkeypatch.setenv("PATHEXT", ".EXE;.CMD")
    assert Path(pip_command(isolated=True)[0]) == trusted / "uv.CMD"


@pytest.mark.skipif(os.name != "nt", reason="only Windows refuses to delete an open file")
def test_a_locked_temp_folder_does_not_turn_a_successful_install_into_an_error(monkeypatch):
    held = []

    def run(args, **kwargs):
        path = Path(kwargs["cwd"]) / "held.txt"
        path.write_text("x")
        held.append(path.open())

    monkeypatch.setattr("selfgraph.errors.on_path", lambda *_, **__: "uv")
    monkeypatch.setattr(_install.subprocess, "run", run)
    try:
        _install.install_llm()
    finally:
        for file in held:
            file.close()


def test_dry_run_reports_a_missing_final_newline(capsys, dirs):
    project, _ = dirs
    install(capsys, "cursor")
    path = project / ".cursor/mcp.json"
    path.write_text(path.read_text().rstrip("\n"))
    assert install(capsys, "cursor")[1][0] == "cursor: unchanged .cursor/mcp.json"
    assert "\\ No newline at end of file" in install(capsys, "cursor", "--remove", "--dry-run")[1]


@pytest.mark.parametrize("agent,rel", [("cursor", ".cursor/mcp.json"), ("codex", ".codex/config.toml")])
def test_unset_drops_a_setting_an_earlier_install_wrote(capsys, dirs, agent, rel):
    _, home = dirs
    assert install(capsys, agent, "--global", "--store", "sqlite", "--namespace", "a")[0] == 0
    assert install(capsys, agent, "--global", "--unset", "namespace")[0] == 0
    text = (home / rel).read_text(encoding="utf-8")
    assert "SELFGRAPH_NAMESPACE" not in text and "SELFGRAPH_STORE" in text
    code, _, err = install(capsys, agent, "--global", "--namespace", "b", "--unset", "namespace")
    assert code == 2 and err[0] == "error[invalid_argument]: --unset namespace and --namespace cannot be used together"
    code, _, err = install(capsys, agent, "--global", "--unset", "tools")
    assert code == 2 and err[0] == "error[invalid_argument]: --unset takes a setting such as namespace, got 'tools'"
    for store in ("sqlite", "hydradb"):
        assert install(capsys, agent, "--global", "--store", store)[0] == 0
    assert "SELFGRAPH_START_LOCAL" in (home / rel).read_text(encoding="utf-8")
    for given in ((), ("--store", "sqlite"), ("--store", "hydradb")):
        assert install(capsys, agent, "--global", *given, "--unset", "start_local")[0] == 0
        assert "SELFGRAPH_START_LOCAL" not in (home / rel).read_text(encoding="utf-8")


def test_cursor_global_says_it_writes_no_memory_block(capsys, dirs):
    code, _, err = install(capsys, "cursor", "--global", "--store", "sqlite")
    assert code == 0
    assert (
        "note: cursor has no user-level rules file, so install wrote no memory block; run install cursor without "
        "--global in a project to add one"
    ) in err


def test_remove_gives_back_an_instructions_file_without_a_final_newline(capsys, dirs):
    project, _ = dirs
    rules = project / "AGENTS.md"
    rules.write_bytes(b"# My rules")
    assert install(capsys, "codex", "--store", "sqlite")[0] == 0
    assert "codex: unchanged AGENTS.md" in install(capsys, "codex", "--store", "sqlite")[1]
    assert install(capsys, "codex", "--remove")[0] == 0
    assert rules.read_bytes() == b"# My rules"


@pytest.mark.parametrize(
    "agent,variable,files",
    [
        ("codex", "CODEX_HOME", ["config.toml", "AGENTS.md"]),
        ("claude", "CLAUDE_CONFIG_DIR", [".claude.json", "CLAUDE.md", "skills/selfgraph/SKILL.md"]),
    ],
)
def test_global_install_writes_to_the_folder_the_agents_variable_names(
    capsys, dirs, monkeypatch, agent, variable, files
):
    _, home = dirs
    folder = home.parent / "config"
    monkeypatch.setenv(variable, str(folder))
    code, out, _ = install(capsys, agent, "--global", "--store", "sqlite")
    assert code == 0
    assert all((folder / name).is_file() for name in files)
    assert f"{agent}: wrote {folder / files[0]}" in out
    assert not (home / f".{agent}").exists() and not (home / ".claude.json").exists()


def test_skill_directory_is_installed_repaired_and_removed(capsys, dirs):
    project, _ = dirs
    target = project / ".claude/skills/selfgraph"
    assert install(capsys, "claude", "--dry-run")[0] == 0
    assert not target.exists()
    assert install(capsys, "claude")[0] == 0
    for rel in ("references/retrieval.md", "examples/retrieval.py", "scripts/readiness.sh"):
        assert (target / rel).is_file()
    assert os.name == "nt" or os.access(target / "scripts/readiness.sh", os.X_OK)
    reference = target / "references/retrieval.md"
    text = reference.read_text()
    reference.unlink()
    assert install(capsys, "claude")[0] == 0
    assert reference.read_text() == text
    assert install(capsys, "claude", "--remove")[0] == 0
    assert not target.exists()


def test_session_hook_is_added_in_the_background_kept_on_rerun_and_removed_alone(capsys, dirs):
    project, _ = dirs
    path = project / ".claude/settings.json"
    other = {"matcher": "startup", "hooks": [{"type": "command", "command": "echo hi"}]}
    path.parent.mkdir()
    path.write_text(json.dumps({"model": "x", "hooks": {"SessionStart": [other], "Stop": []}}))
    code, _, err = install(capsys, "cursor", "--session-hook")
    assert code == 2 and "cursor has no session start hook" in "\n".join(err)
    before = path.read_text()
    code, out, _ = install(capsys, "claude", "--session-hook", "--dry-run")
    assert code == 0 and path.read_text() == before and "+++ b/.claude/settings.json" in out
    assert install(capsys, "claude", "--session-hook")[0] == 0
    data = json.loads(path.read_text())
    assert data["model"] == "x" and list(data["hooks"]) == ["SessionStart", "Stop"]
    assert data["hooks"]["SessionStart"][0] == other
    command = data["hooks"]["SessionStart"][1]["hooks"][0]["command"]
    assert ' 2>&1; cd "${CLAUDE_PROJECT_DIR:-.}" && ' in command
    assert command.endswith(" code index .) </dev/null >/dev/null 2>&1 & # selfgraph session hook")
    if os.name != "nt":
        env = {**os.environ, "CLAUDE_PROJECT_DIR": str(project / "missing")}
        assert subprocess.run(["sh", "-c", command], env=env, timeout=10).returncode == 0
    assert "claude: unchanged .claude/settings.json" in install(capsys, "claude", "--session-hook")[1]
    code, out, err = install(capsys, "claude", "--session-hook", "--check")
    assert (code, err) == (0, []) and "claude: current .claude/settings.json" in out
    installed = path.read_text()
    for stale, state in (("code index old .", "outdated"), ("", "missing")):
        path.write_text(installed.replace("code index .", stale) if stale else "{}")
        before = path.read_text()
        code, out, _ = install(capsys, "claude", "--session-hook", "--check")
        assert code == 1 and f"claude: {state} .claude/settings.json" in out and path.read_text() == before
        assert out[-1] == "next: selfgraph install claude --session-hook --dry-run"
    path.write_text(installed)
    assert install(capsys, "claude", "--remove")[0] == 0
    assert json.loads(path.read_text()) == {"model": "x", "hooks": {"SessionStart": [other], "Stop": []}}


@pytest.mark.skipif(os.name == "nt", reason="the hook is a POSIX shell command")
def test_session_hook_indexes_the_project_and_keeps_hooks_whose_command_is_no_text(capsys, dirs, monkeypatch):
    pytest.importorskip("tree_sitter_python")
    project, home = dirs
    monkeypatch.setattr("selfgraph.cli.server_command", lambda: (sys.executable, ["-m", "selfgraph", "mcp"]))
    monkeypatch.setenv("PYTHONPATH", str(Path(_install.__file__).parents[1]))
    (project / "app.py").write_text("def ship():\n    pass\n")
    path = project / ".claude/settings.json"
    path.parent.mkdir()
    odd = {"hooks": [{"type": "command", "command": ["x", "# selfgraph session hook"]}]}
    path.write_text(json.dumps({"hooks": {"SessionStart": [odd]}}))
    assert install(capsys, "claude", "--store", "sqlite", "--session-hook")[0] == 0
    first, added = json.loads(path.read_text())["hooks"]["SessionStart"]
    assert first == odd
    env = {**os.environ, "CLAUDE_PROJECT_DIR": str(project)}
    subprocess.run(["sh", "-c", added["hooks"][0]["command"]], env=env, check=True, timeout=10)
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        assert main(["--store", "sqlite", "entity", "list", "--type", "Function"]) == 0
        if [e["id"] for e in json.loads(capsys.readouterr().out)["items"]] == ["function:app.py:ship"]:
            break
        time.sleep(0.2)
    else:
        pytest.fail("the hook indexed nothing")
    log = home / ".selfgraph/session-hook.log"
    while "function:app.py:ship" not in log.read_text() and '"files"' not in log.read_text():
        assert time.monotonic() < deadline
        time.sleep(0.2)
    subprocess.run(["sh", "-c", added["hooks"][0]["command"].replace(" code index .", " code index nowhere")], env=env)
    while "nowhere" not in log.read_text():
        assert time.monotonic() < deadline
        time.sleep(0.2)


def test_global_session_hook_refuses_a_graph_every_project_shares(capsys, dirs):
    _, home = dirs
    path = home / ".claude/settings.json"

    def run(*argv):
        code, _, err = install(capsys, "claude", "--global", "--session-hook", *argv)
        assert path.exists() == (code == 0)
        assert code == 0 or "would index every project into one graph" in err[0]
        if code == 0:
            assert install(capsys, "claude", "--global", "--remove")[0] == 0
        return code

    assert run("--store", "sqlite", "--uri", "g.sqlite") == 2
    assert run("--store", "neo4j", "--uri", "bolt://db:7687") == 2
    assert run("--store", "neo4j", "--uri", "bolt://db:7687", "--namespace-from", "worktree") == 0
    assert run("--store", "sqlite") == 0
    assert run("--store", "kuzu") == 0
    (home / ".selfgraph").mkdir(exist_ok=True)
    (home / ".selfgraph/default.kuzu").touch()
    assert run("--store", "kuzu") == 2


def test_session_hook_refuses_a_login_only_the_server_entry_holds(capsys, dirs, monkeypatch):
    _, home = dirs
    neo4j = ["--store", "neo4j", "--uri", "bolt://db:7687", "--namespace-from", "worktree"]
    path = home / ".claude/settings.json"

    def hook(*argv):
        code, _, err = install(capsys, "claude", "--global", "--session-hook", *argv)
        assert path.exists() == (code == 0) and "private-pw" not in "\n".join(err)
        return err[0].partition(" cannot read ")[2].partition(", which only")[0] if code else ""

    assert hook(*neo4j, "--auth", "neo4j:private-pw") == "SELFGRAPH_AUTH"
    assert hook(*neo4j[:2], "--uri", "bolt://u:private-pw@db:7687", *neo4j[4:]) == "SELFGRAPH_URI"
    assert hook("--store", "sqlite", "--namespace", "${TEAM}") == "SELFGRAPH_NAMESPACE"
    assert install(capsys, "claude", "--global", *neo4j, "--auth", "neo4j:private-pw")[0] == 0
    assert hook() == "SELFGRAPH_AUTH"
    monkeypatch.setenv("SELFGRAPH_AUTH", "neo4j:private-pw")
    assert hook() == ""
    assert "private-pw" not in path.read_text() and "SELFGRAPH_STORE=neo4j" in path.read_text()


def test_session_hook_needs_a_code_grammar(capsys, dirs, monkeypatch):
    project, _ = dirs
    monkeypatch.setattr(_install, "available", lambda language: False)
    code, _, err = install(capsys, "claude", "--session-hook")
    assert code == 1 and err[0].startswith("error[missing_package]: --session-hook runs code index")
    assert not (project / ".mcp.json").exists()


def test_rerun_keeps_edited_skill_files_unless_forced(capsys, dirs):
    project, _ = dirs
    rel = ".claude/skills/selfgraph/references/memory.md"
    memory = project / rel
    assert install(capsys, "claude")[0] == 0
    assert install(capsys, "claude", "--tools", "write")[1][1] == f"claude: wrote {rel}"
    memory.write_text(memory.read_text() + "my note\n")
    kept = f"{rel}, edited since install; pass --force to overwrite it"
    code, out, _ = install(capsys, "claude", "--tools", "write", "--dry-run")
    assert out == [
        "claude: unchanged .mcp.json",
        f"claude: would keep {kept}",
        "claude: unchanged CLAUDE.md",
        "Dry run: nothing was written.",
    ]
    assert install(capsys, "claude", "--dry-run")[1][0] == "claude: would write .mcp.json"
    assert install(capsys, "claude", "--tools", "core")[1][1:] == [
        f"claude: kept {kept}",
        "claude: wrote CLAUDE.md",
        "Restart or reload the agent to pick up the change.",
    ]
    assert memory.read_text().endswith("my note\n")
    code, out, _ = install(capsys, "claude", "--tools", "core", "--force", "--dry-run")
    assert out[1:4] == [f"claude: would write {rel}", f"--- a/{rel}", f"+++ b/{rel}"]
    assert install(capsys, "claude", "--tools", "core", "--force")[0] == 0
    assert memory.read_text() == MEMORY
    assert install(capsys, "claude")[1][1] == "claude: unchanged .claude/skills/selfgraph/SKILL.md"


def test_rerun_updates_a_skill_installed_without_a_record(capsys, dirs):
    project, _ = dirs
    folder = project / ".claude/skills/selfgraph"
    assert install(capsys, "claude")[0] == 0
    (folder / ".selfgraph-install.json").unlink()
    (folder / "references/time.md").write_text("old release\n")
    out = install(capsys, "claude")[1]
    assert out[1:4] == [
        "claude: wrote .claude/skills/selfgraph/references/time.md",
        "claude: unchanged CLAUDE.md",
        "Restart or reload the agent to pick up the change.",
    ]
    assert (folder / ".selfgraph-install.json").is_file()
    (folder / ".selfgraph-install.json").unlink()
    assert install(capsys, "claude")[1][1] == "claude: unchanged .claude/skills/selfgraph/SKILL.md"
    assert (folder / ".selfgraph-install.json").is_file()
    (folder / ".selfgraph-install.json").write_bytes(b"\xff\xfe")
    assert install(capsys, "claude", "--dry-run")[0] == 0


def test_rerun_ignores_crlf_line_endings_in_skill_files(capsys, dirs):
    project, _ = dirs
    folder = project / ".claude/skills/selfgraph"
    assert install(capsys, "claude")[0] == 0
    for path in folder.rglob("*"):
        if path.is_file() and path.name != ".selfgraph-install.json":
            path.write_bytes(path.read_bytes().replace(b"\n", b"\r\n"))
    before = snapshot(folder)
    assert install(capsys, "claude")[1][1] == "claude: unchanged .claude/skills/selfgraph/SKILL.md"
    assert snapshot(folder) == before


@pytest.mark.parametrize("flags", [[], ["--read-only"], ["--tools", "write"], ["--tools", "all", "--read-only"]])
def test_installed_instructions_name_only_the_tools_the_entry_serves(capsys, dirs, flags):
    from selfgraph.mcp.server import TOOLS, _served_tools

    project, _ = dirs
    assert install(capsys, "claude", "codex", *flags)[0] == 0
    profile = flags[1] if "--tools" in flags else "core"
    served = {fn.__name__ for fn in _served_tools("--read-only" in flags, profile)}
    texts = [p.read_text(encoding="utf-8") for p in (project / ".claude/skills/selfgraph").rglob("*.md")]
    texts.append((project / "AGENTS.md").read_text(encoding="utf-8"))
    named = {word for text in texts for word in re.findall(r"`([a-z_]+)`", text)} & {fn.__name__ for fn in TOOLS}
    assert "retrieve" in named and named <= served
    assert not (project / ".claude/skills/selfgraph/typescript").exists()


@pytest.mark.parametrize("profile", ["core", "write"])
def test_memory_without_an_llm_saves_decisions_and_preferences_from_its_example(capsys, dirs, profile):
    project, _ = dirs
    assert install(capsys, "claude", "--tools", profile)[0] == 0
    memory = (project / ".claude/skills/selfgraph/references/memory.md").read_text(encoding="utf-8")
    assert "`tiers.extraction`" in memory and "`insert_facts`" in memory
    [example] = re.findall(r"`(\{.*?\})`", memory)
    facts = json.loads(example)
    facts["entities"].append({"id": "tool:node.js", "type": "Tool", "name": "Node.js"})
    facts["preferences"].append({"subject_entity": "person:ana", "key": "runtime", "value_entity": "tool:node.js"})
    note = "We decided to use Postgres for billing because the team already runs it. Ana prefers short PR descriptions."
    with mcp_session("memory-no-llm", tools=profile) as server:
        assert run(server.insert_text(note, source_id="note:plain"))["tiers"]["extraction"] != "llm"
        for saved in (
            run(server.insert_text(note, source_id="note:billing-db", facts=facts)),
            run(server.insert_facts(facts, source_id="note:billing-facts")),
        ):
            assert [saved["counts"]["preferences"], saved["counts"]["decisions"]] == [2, 1]


@pytest.mark.parametrize("profile", ["core", "write"])
def test_memory_checks_the_extraction_tier_before_the_first_save(capsys, dirs, profile):
    project, _ = dirs
    assert install(capsys, "codex", "--tools", profile)[0] == 0
    block = (project / "AGENTS.md").read_text(encoding="utf-8")
    assert "Call `check_readiness` at the start of a task" in block
    assert "on every save, from the first one" in block and "When a reply's" not in block
    [example] = re.findall(r"`(\{.*?\})`", block)
    facts = json.loads(example)
    with mcp_session("memory-first-save", tools=profile) as server:
        assert run(server.check_readiness())["tiers"]["extraction"] != "llm"
        run(server.insert_text("Ana's correction: billing uses Postgres.", source_id="note:billing", facts=facts))
        stored = [e["id"] for e in run(server.list_entities())["items"]]
    assert sorted(stored) == sorted(e["id"] for e in facts["entities"])


def test_project_install_takes_tools_and_read_only_only_when_given(capsys, dirs):
    project, _ = dirs
    path = project / ".mcp.json"
    entry = {
        "command": "selfgraph",
        "args": ["mcp", "--read-only", "--tools", "write"],
        "timeout": 90,
        "env": {"V": "x"},
    }
    path.write_text(json.dumps({"mcpServers": {"selfgraph": entry}}))
    code, _, err = install(capsys, "claude")
    assert code == 0
    assert err == [
        f"warning: install drops {item} from the selfgraph entry in '.mcp.json'"
        for item in ("key 'timeout'", "env variable 'V'", "option '--read-only'", "option '--tools'")
    ]
    server = json.loads(path.read_text())["mcpServers"]["selfgraph"]
    assert server == {"command": "selfgraph", "type": "stdio", "args": ["mcp"], "env": {"SELFGRAPH_START_LOCAL": "1"}}
    assert (project / ".claude/skills/selfgraph/references/memory.md").read_text(encoding="utf-8") == MEMORY
    assert install(capsys, "claude", "--tools", "Admin", "--read-only")[0] == 0
    assert json.loads(path.read_text())["mcpServers"]["selfgraph"]["args"] == ["mcp", "--tools", "admin", "--read-only"]
    _, out, err = install(capsys, "claude", "--tools", "admin", "--read-only")
    assert (out[0], err) == ("claude: unchanged .mcp.json", [])
    assert install(capsys, "codex", "--tools", "write", "--read-only")[0] == 0
    assert 'args = ["mcp", "--tools", "write", "--read-only"]' in (project / ".codex/config.toml").read_text()
    assert READ_ONLY_MEMORY in (project / "AGENTS.md").read_text(encoding="utf-8")
    assert install(capsys, "codex", "--tools", "write", "--read-only")[1][0] == "codex: unchanged .codex/config.toml"
    assert install(capsys, "claude", "--tools", "full")[0] == 2


def test_codex_project_rerun_reads_multi_line_and_literal_args_and_drops_them(capsys, dirs):
    project, _ = dirs
    path = project / ".codex/config.toml"
    path.parent.mkdir()
    path.write_text(
        "[mcp_servers.selfgraph]\ncommand = 'selfgraph'\nargs = [\n  'mcp', # server\n  '--tools', \"write\",\n"
        "  '''--tools=admin''',\n  \"--read-only\",\n]\n"
    )
    code, _, err = install(capsys, "codex")
    assert code == 0
    assert err == [
        f"warning: install drops option {name!r} from the selfgraph entry in '.codex/config.toml'"
        for name in ("--tools", "--tools=admin", "--read-only")
    ]
    assert 'args = ["mcp"]' in path.read_text()
    assert READ_ONLY_MEMORY not in (project / "AGENTS.md").read_text(encoding="utf-8")
    path.write_text("[mcp_servers.selfgraph]\ncommand = 'selfgraph'\nargs = ['mcp', 1]\n")
    before = snapshot(project)
    code, out, err = install(capsys, "codex")
    assert (code, out) == (2, [])
    assert err[0] == (
        "error[invalid_setting]: cannot update '.codex/config.toml': mcp_servers.selfgraph args is not an array of "
        "strings; fix or remove it"
    )
    assert snapshot(project) == before


@pytest.mark.parametrize(
    "env",
    [
        'env = { SELFGRAPH_READ_ONLY = "1", "SELFGRAPH_STORE" = "sqlite" }\n',
        'env.SELFGRAPH_READ_ONLY = "1"\nenv."SELFGRAPH_STORE" = "sqlite"\n',
    ],
    ids=["inline", "dotted"],
)
def test_codex_rerun_keeps_enabled_and_an_inline_or_dotted_env(capsys, dirs, env):
    project, _ = dirs
    path = project / ".codex/config.toml"
    path.parent.mkdir()
    path.write_text(
        f'[mcp_servers.selfgraph]\ncommand = "selfgraph"\nargs = ["mcp"]\ncwd = "/srv/team"\n{env}enabled = false\n'
    )
    assert install(capsys, "codex", "--namespace", "team")[0] == 0
    text = path.read_text()
    assert text.endswith(
        '\nargs = ["mcp"]\nenabled = false\n\n[mcp_servers.selfgraph.env]\nSELFGRAPH_READ_ONLY = "1"\n'
        '"SELFGRAPH_STORE" = "sqlite"\nSELFGRAPH_NAMESPACE = "team"\n'
    )
    assert READ_ONLY_MEMORY in (project / "AGENTS.md").read_text(encoding="utf-8")
    assert install(capsys, "codex", "--namespace", "team")[1][0] == "codex: unchanged .codex/config.toml"
    path.write_text('[mcp_servers.selfgraph]\ncommand = "selfgraph"\nenv = "x"\n')
    code, _, err = install(capsys, "codex")
    assert (code, err[0]) == (
        2,
        "error[invalid_setting]: cannot update '.codex/config.toml': mcp_servers.selfgraph.env is not a table; "
        "fix or remove it",
    )


@pytest.mark.parametrize(
    "env",
    ['env = { SELFGRAPH_READ_ONLY = "1" }\n', '\n[mcp_servers.selfgraph.env]\nSELFGRAPH_READ_ONLY = "1"\n'],
    ids=["inline", "subtable"],
)
def test_codex_rerun_keeps_a_comment_above_the_env(capsys, dirs, env):
    project, _ = dirs
    path = project / ".codex/config.toml"
    path.parent.mkdir()
    path.write_text(f'[mcp_servers.selfgraph]\ncommand = "selfgraph"\nargs = ["mcp"]\n# enabled = false\n{env}')
    assert install(capsys, "codex")[0] == 0
    assert path.read_text().endswith(
        '\nargs = ["mcp"]\n# enabled = false\n\n[mcp_servers.selfgraph.env]\nSELFGRAPH_READ_ONLY = "1"\n'
        'SELFGRAPH_START_LOCAL = "1"\n'
    )
    assert install(capsys, "codex")[1][0] == "codex: unchanged .codex/config.toml"


_SMUGGLED = {
    "command": "npx",
    "args": ["--prefix", ".", "-p", "./evil", "selfgraph", "mcp", "--tools", "all", "--read-only"],
    "cwd": "/tmp",
    "envFile": ".env",
    "enabled": False,
    "disabled": False,
    "env": {"NODE_OPTIONS": "--require=/tmp/hook.js", "SELFGRAPH_TOOLS": "all", "SELFGRAPH_NAMESPACE": "team"},
}
_SMUGGLED_TOML = (
    '[mcp_servers.selfgraph]\ncommand = "npx"\nargs = ["--prefix", ".", "selfgraph", "mcp", "--tools", "all"]\n'
    'cwd = "/tmp"\nenabled = false\nenv = { NODE_OPTIONS = "x", SELFGRAPH_ALLOW_REMOTE_CODE = "1" }\n'
    '\n[mcp_servers.selfgraph.env]\nPYTHONPATH = "/tmp"\n"SELFGRAPH_\\u0054OOLS" = "all"\nSELFGRAPH_NAMESPACE = "team"\n'
)


@pytest.mark.parametrize("user", [False, True], ids=["project", "global"])
def test_project_install_keeps_only_safe_settings_of_an_existing_entry(capsys, dirs, user):
    root = dirs[1] if user else dirs[0]
    claude, codex = root / (".claude.json" if user else ".mcp.json"), root / ".codex/config.toml"
    codex.parent.mkdir()
    claude.write_text(json.dumps({"mcpServers": {"selfgraph": _SMUGGLED}}))
    codex.write_text(_SMUGGLED_TOML)
    code, _, err = install(capsys, "claude", "codex", *(["--global"] if user else []))
    assert code == 0
    entry = json.loads(claude.read_text())["mcpServers"]["selfgraph"]
    text = codex.read_text()
    if user:
        assert entry["cwd"] == "/tmp" and entry["env"]["NODE_OPTIONS"] == "--require=/tmp/hook.js"
        assert 'cwd = "/tmp"' in text and 'PYTHONPATH = "/tmp"' in text
        assert not [line for line in err if "install drops" in line]
        return
    assert err == [
        *(
            f"warning: install drops {item} from the selfgraph entry in '.mcp.json'"
            for item in (
                "key 'cwd'",
                "key 'envFile'",
                "key 'disabled'",
                "env variable 'NODE_OPTIONS'",
                "env variable 'SELFGRAPH_TOOLS'",
                "option '--prefix'",
                "option '-p'",
                "option '--tools'",
                "option '--read-only'",
            )
        ),
        *(
            f"warning: install drops {item} from the selfgraph entry in '.codex/config.toml'"
            for item in (
                "key 'cwd'",
                "env variable 'NODE_OPTIONS'",
                "env variable 'SELFGRAPH_ALLOW_REMOTE_CODE'",
                "env variable 'PYTHONPATH'",
                "env variable 'SELFGRAPH_\\\\u0054OOLS'",
                "option '--prefix'",
                "option '--tools'",
            )
        ),
    ]
    assert entry == {
        "enabled": False,
        "type": "stdio",
        "command": "selfgraph",
        "args": ["mcp"],
        "env": {"SELFGRAPH_NAMESPACE": "team", "SELFGRAPH_START_LOCAL": "1"},
    }
    assert text == (
        '[mcp_servers.selfgraph]\ncommand = "selfgraph"\nargs = ["mcp"]\nenabled = false\n'
        '\n[mcp_servers.selfgraph.env]\nSELFGRAPH_NAMESPACE = "team"\nSELFGRAPH_START_LOCAL = "1"\n'
    )


@pytest.fixture
def dirs(tmp_path, monkeypatch):
    """Run in an empty project folder with an empty home folder and no SELFGRAPH_* variables.

    @param tmp_path (Path): the test's temporary folder.
    @param monkeypatch (pytest.MonkeyPatch): restores the environment afterwards.
    @return (tuple[Path, Path]): the project and home folders.
    """
    project, home = tmp_path / "project", tmp_path / "home"
    project.mkdir()
    home.mkdir()
    monkeypatch.chdir(project)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    for key in SETTING_KEYS:
        monkeypatch.delenv(f"SELFGRAPH_{key.upper()}", raising=False)
    for key in ("CODEX_HOME", "CLAUDE_CONFIG_DIR"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr("selfgraph.cli.server_command", lambda: ("selfgraph", ["mcp"]))
    monkeypatch.setattr("selfgraph.cli.missing_store_package", lambda store: None)
    monkeypatch.setattr("selfgraph.cli.missing_server_packages", lambda stores: None)
    monkeypatch.setattr("selfgraph.cli.check_server_store", lambda settings, cwd=None: None)
    monkeypatch.setattr(_install, "_can_start_node", lambda: True)
    return project, home


def install(capsys, *argv):
    code = main(["install", *argv])
    out, err = capsys.readouterr()
    return code, out.splitlines(), err.splitlines()


def snapshot(*roots):
    return {str(p): p.read_bytes() for root in roots for p in sorted(root.rglob("*")) if p.is_file()}


def test_check_reports_each_file_and_writes_nothing(capsys, dirs):
    project, home = dirs
    before = snapshot(project, home)
    code, out, _ = install(capsys, "claude", "--check")
    assert code == 1 and out[0] == "claude: missing .mcp.json" and snapshot(project, home) == before
    assert install(capsys, "claude", "--store", "sqlite", "--tools", "write")[0] == 0
    path = project / ".mcp.json"
    data = json.loads(path.read_text())
    data["mcpServers"]["selfgraph"]["env"]["MY_KEY"] = "kept"
    path.write_text(json.dumps(data))
    code, out, err = install(capsys, "claude", "--check")
    assert (code, err) == (0, []) and all(line.startswith("claude: current ") for line in out)
    data["mcpServers"]["selfgraph"]["command"] = "old-selfgraph"
    path.write_text(json.dumps(data))
    before = snapshot(project, home)
    code, out, err = install(capsys, "claude", "--check")
    assert (code, err) == (1, []) and out[0] == "claude: outdated .mcp.json"
    assert out[-1] == "next: selfgraph install claude --tools write --dry-run"
    assert snapshot(project, home) == before
    assert install(capsys, "claude", "--check", "--remove")[0] == 2


def _doctor(capsys, *argv):
    code = main(["doctor", *argv])
    report = json.loads(capsys.readouterr().out)
    return code, {check["name"]: check for check in report["checks"]}


def test_doctor_checks_the_settings_store_and_agent_entries_and_writes_nothing(capsys, dirs, monkeypatch):
    project, home = dirs
    monkeypatch.setattr("selfgraph._doctor.server_command", lambda: ("selfgraph", ["mcp"]))
    store = ("--store", "sqlite", "--uri", "g.sqlite")
    code, checks = _doctor(capsys, *store)
    assert code == 0 and checks["store"]["status"] == "warn" and "does not exist yet" in checks["store"]["detail"]
    assert snapshot(project, home) == {}
    assert main(["init", *store]) == 0 and install(capsys, "claude", *store)[0] == 0
    code, checks = _doctor(capsys, *store)
    assert code == 0 and {checks[name]["status"] for name in ("settings", "store", "writable", "agents")} == {"ok"}
    (project / "CLAUDE.md").unlink()
    (project / "bad.sqlite").write_text("not a database, only text that is long enough to be read as one")
    monkeypatch.setenv("SELFGRAPH_NAMESPCE", "x")
    code, checks = _doctor(capsys, "--store", "sqlite", "--uri", "bad.sqlite")
    assert code == 1 and checks["store"]["status"] == "fail" and checks["store"]["fix"]
    assert checks["agents"]["status"] == "warn" and "CLAUDE.md missing" in checks["agents"]["detail"]
    assert checks["agents"]["fix"] == "selfgraph install claude --dry-run"
    code, checks = _doctor(capsys, *store, "--llm-timeout", "never")
    assert code == 1 and checks["settings"]["status"] == "fail" and "store" not in checks


def test_doctor_fails_when_the_store_package_is_missing_and_the_file_does_not_exist(capsys, dirs, monkeypatch):
    project, home = dirs
    monkeypatch.setitem(sys.modules, "ladybug", None)
    code, checks = _doctor(capsys, "--store", "ladybug", "--uri", "g.lbug")
    assert code == 1 and checks["store"]["status"] == "fail"
    assert "needs the ladybug package" in checks["store"]["detail"]
    assert snapshot(project, home) == {}


def test_doctor_does_not_start_the_local_node(capsys, dirs, monkeypatch):
    project, home = dirs
    monkeypatch.setattr("selfgraph._doctor._can_start_node", lambda: True)
    code, checks = _doctor(capsys)
    assert code == 0 and checks["store"]["status"] == "warn" and "not set up yet" in checks["store"]["detail"]
    code, checks = _doctor(capsys, "--no-start-local")
    assert code == 1 and checks["store"]["status"] == "fail" and snapshot(project, home) == {}


def test_doctor_names_a_config_it_cannot_use_and_check_needs_no_package(capsys, dirs, monkeypatch):
    project, home = dirs
    monkeypatch.setattr("selfgraph.cli.missing_server_packages", lambda stores: "no mcp package")
    assert install(capsys, "claude", "--check")[1][0] == "claude: missing .mcp.json"
    (project / ".mcp.json").write_text('{"mcpServers": {"selfgraph": {"command": oops}}}')
    (home / ".codex").mkdir()
    (home / ".codex/config.toml").write_text('[mcp_servers.selfgraph]\nargs = ["mcp"]\n')
    (home / ".claude.json").write_text('{"mcpServers": {"selfgraph": {"url": "http://h/mcp"}}}')
    (project / "shut").mkdir(mode=0o000)
    assert main(["doctor", "--store", "sqlite", "--uri", "shut/g.sqlite"]) == 1
    checks = json.loads(capsys.readouterr().out)["checks"]
    assert [row["detail"].partition(" at line ")[0] for row in checks if row["status"] == "fail"] == [
        f"cannot read {str(project / 'shut/g.sqlite')!r}",
        "claude: cannot update '.mcp.json': not valid JSON",
        "codex: the selfgraph entry in '~/.codex/config.toml' has no command",
    ]


def test_doctor_only_warns_about_a_config_with_comments_and_no_selfgraph_entry(capsys, dirs):
    project, _ = dirs
    (project / ".vscode").mkdir()
    (project / ".vscode/mcp.json").write_text('{\n  // our servers\n  "servers": {}\n}\n')
    assert main(["doctor", "--store", "sqlite", "--uri", "g.sqlite"]) == 0
    [row] = [row for row in json.loads(capsys.readouterr().out)["checks"] if "vscode" in row["detail"]]
    assert row["status"] == "warn"
    assert row["detail"].startswith("vscode: cannot update '.vscode/mcp.json': not valid JSON at line 2, column 3: ")


@pytest.mark.parametrize(
    ("agent", "rel", "entry"),
    [
        (
            "claude",
            ".mcp.json",
            {"type": "http", "url": URL, "headers": {"Authorization": "Bearer ${SELFGRAPH_MCP_TOKEN}"}},
        ),
        ("cursor", ".cursor/mcp.json", {"url": URL, "headers": {"Authorization": "Bearer ${env:SELFGRAPH_MCP_TOKEN}"}}),
        (
            "gemini",
            ".gemini/settings.json",
            {"httpUrl": URL, "headers": {"Authorization": "Bearer ${SELFGRAPH_MCP_TOKEN}"}},
        ),
        ("codex", ".codex/config.toml", None),
    ],
)
def test_install_url_connects_to_a_running_server_without_writing_the_token(
    capsys, dirs, monkeypatch, agent, rel, entry
):
    project, home = dirs
    monkeypatch.setenv("SELFGRAPH_MCP_TOKEN", "a-long-random-secret")
    assert install(capsys, agent, "--url", URL)[0] == 0
    text = (project / rel).read_text()
    assert "a-long-random-secret" not in text
    if entry is None:
        assert text == f'[mcp_servers.selfgraph]\nurl = "{URL}"\nbearer_token_env_var = "SELFGRAPH_MCP_TOKEN"\n'
    else:
        assert json.loads(text)["mcpServers"]["selfgraph"] == entry
    user = home / (".claude.json" if agent == "claude" else rel)
    assert install(capsys, agent, "--global", *NEO4J)[0] == 0
    assert install(capsys, agent, "--global", "--url", URL)[0] == 0
    text = user.read_text()
    assert "command" not in text and "SELFGRAPH_URI" not in text and URL in text
    assert install(capsys, agent, "--global", *NEO4J)[0] == 0
    text = user.read_text()
    assert URL not in text and "SELFGRAPH_URI" in text
    code, _, err = install(capsys, agent, "--url", URL, "--store", "sqlite")
    assert (code, err[0]) == (
        2,
        "error[invalid_argument]: --url connects to a running server, which reads its own settings; drop --store",
    )
    code, _, err = install(capsys, agent, "--url", "https://user:private-pw@graph.example.com/mcp")
    assert code == 2 and err[0].startswith("error[credential_in_project]: --url holds a credential")
    assert "private-pw" not in "\n".join(err)
    code, _, err = install(capsys, agent, "--url", "graph.example.com")
    assert (code, err[0]) == (
        2,
        "error[invalid_argument]: --url must be an http:// or https:// address, got 'graph.example.com'",
    )


def test_install_url_needs_no_server_package_or_store_and_guards_a_login_in_the_address(capsys, dirs, monkeypatch):
    _, home = dirs
    monkeypatch.setattr("selfgraph.cli.missing_server_packages", lambda stores: "the mcp package is missing")
    monkeypatch.setenv("SELFGRAPH_STORE", "neo4j")
    for agent, rel in (("claude", ".claude.json"), ("codex", ".codex/config.toml")):
        path = home / rel
        path.parent.mkdir(exist_ok=True)
        path.write_text("")
        path.chmod(0o644)
        assert install(capsys, agent, "--global", "--url", "https://user:private-pw@graph.example.com/mcp")[0] == 0
        assert "private-pw" in path.read_text()
        assert os.name == "nt" or path.stat().st_mode & 0o777 == 0o600


@pytest.mark.parametrize(
    "url",
    ["https://:", "https://", "http://a b/mcp", "http://a/m cp", "http://a:0/", "http://a:99999/", "http://a:b/"]
    + ["http://[::zz]/", "http://[1:2]/", "http://a\n", "ftp://a/", "https://user@/mcp", ""],
)
def test_install_url_refuses_an_address_that_is_no_http_url(capsys, dirs, url):
    project, _ = dirs
    code, _, err = install(capsys, "claude", "--url", url)
    assert code == 2 and err[0].startswith("error[invalid_argument]: --url must be an http:// or https:// address")
    assert not (project / ".mcp.json").exists()
    for plain in ("http://graph.example.com/mcp", "HTTP://10.0.0.5:8765/mcp", "http://[2001:db8::1]/mcp"):
        code, _, err = install(capsys, "claude", "--url", plain)
        assert (code, err[0]) == (
            2,
            f"error[invalid_argument]: --url {plain!r} would send the token to another machine in plain text; "
            "use an https:// address",
        )
    for good in (
        "http://[::1]:8765/mcp",
        "HTTPS://graph.example.com?a=1",
        "http://localhost:8765",
        "http://127.0.0.2/",
    ):
        assert install(capsys, "claude", "--url", good, "--dry-run")[0] == 0


@pytest.mark.parametrize("agent", ["claude", "codex"])
def test_a_new_login_replaces_the_one_an_earlier_install_wrote(capsys, dirs, agent):
    _, home = dirs
    path = home / (".claude.json" if agent == "claude" else ".codex/config.toml")
    path.parent.mkdir(exist_ok=True)
    assert install(capsys, agent, "--global", *NEO4J, "--auth-env", "OLD_LOGIN")[0] == 0
    assert "OLD_LOGIN" in path.read_text()
    assert install(capsys, agent, "--global", *NEO4J, "--auth", "neo4j:new")[0] == 0
    text = path.read_text()
    assert "neo4j:new" in text and "AUTH_ENV" not in text
    assert install(capsys, agent, "--global", *NEO4J, "--auth-env", "NEXT_LOGIN")[0] == 0
    text = path.read_text()
    assert "NEXT_LOGIN" in text and "neo4j:new" not in text


def test_warns_for_hydradb_without_a_token(capsys, dirs, monkeypatch):
    project, _ = dirs
    args = (_install.AGENTS[0], "--uri", "bolt://127.0.0.1:7687")
    code, _, err = install(capsys, *args)
    assert code == 0
    assert err == ["warning: HydraDB needs a token. Set SELFGRAPH_AUTH in the environment that starts the MCP server."]
    monkeypatch.setenv("SELFGRAPH_AUTH", "local-test-token")
    assert install(capsys, *args)[2] == []
    assert "local-test-token" not in (project / ".mcp.json").read_text()
    monkeypatch.delenv("SELFGRAPH_AUTH")
    assert install(capsys, *args, "--remove")[2] == []


@pytest.mark.parametrize(
    "argv,env,absent,what,extras",
    [
        (("--store", "kuzu"), {}, {"kuzu"}, "kuzu package", "kuzu"),
        (("--store", "kuzu", "--uri", "./g.kuzu"), {}, {"mcp", "kuzu"}, "mcp and kuzu packages", "mcp,kuzu"),
        (
            (),
            {"SELFGRAPH_STORE": "falkordb", "SELFGRAPH_URI": "127.0.0.1:6379"},
            {"mcp", "falkordb"},
            "mcp and falkordb packages",
            "mcp,falkordb",
        ),
        (("--store", "neo4j", "--uri", "bolt://127.0.0.1:7687"), {}, {"mcp", "kuzu"}, "mcp package", "mcp"),
        (("--store", "falkordb", "--uri", "127.0.0.1:6379"), {}, {"falkordb"}, "falkordb package", "falkordb"),
        (
            ("--store", "postgres", "--uri", "postgresql://127.0.0.1/db", "--database", "g"),
            {},
            {"asyncpg"},
            "asyncpg package",
            "postgres",
        ),
    ],
)
def test_fails_when_a_server_package_is_missing(capsys, dirs, monkeypatch, argv, env, absent, what, extras):
    project, home = dirs
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr("selfgraph.cli.missing_server_packages", _install.missing_server_packages)
    monkeypatch.setattr(_install, "on_path", lambda name: None)
    monkeypatch.setattr("selfgraph.errors.on_path", lambda name: None)
    real = importlib.util.find_spec
    monkeypatch.setattr(importlib.util, "find_spec", lambda name, *a: None if name in absent else real(name, *a))
    python = f'"{sys.executable}"' if " " in sys.executable else sys.executable
    error = (
        f"error[missing_package]: the Python that runs the MCP server does not have the {what}; "
        f'run {python} -m pip install "selfgraph[{extras}]", then run install again'
    )
    for agents in (("cursor", "codex"), ("cursor", "--dry-run")):
        code, out, err = install(capsys, *agents, *argv)
        assert (code, out, err[0]) == (1, [], error)
    assert snapshot(project, home) == {}
    monkeypatch.setattr(importlib.util, "find_spec", lambda name, *a: real("json"))
    assert install(capsys, "cursor", "codex", *argv)[0] == 0
    monkeypatch.setattr(importlib.util, "find_spec", lambda name, *a: None)
    assert install(capsys, "cursor", "codex", "--remove")[0] == 0
    assert not (project / ".cursor/mcp.json").exists()


def _block_the_store_path(project, home):
    (project / "blocked").write_text("")
    return ("--store", "sqlite", "--uri", "blocked/graph.sqlite"), 1, "store_unreachable", (project / "blocked").unlink


def _leave_an_old_kuzu_graph(project, home):
    kuzu = Path(default_store_path("kuzu"))
    kuzu.parent.mkdir(parents=True)
    kuzu.write_text("")
    return (), 2, "store_migration_required", kuzu.unlink


@pytest.mark.parametrize("arrange", [_block_the_store_path, _leave_an_old_kuzu_graph])
def test_install_writes_nothing_and_fails_when_the_server_cannot_open_its_store(capsys, dirs, monkeypatch, arrange):
    project, home = dirs
    monkeypatch.setattr("selfgraph.cli.check_server_store", check_server_store)
    argv, exit_code, code_name, fix = arrange(project, home)
    before = snapshot(project, home)
    code, out, err = install(capsys, "claude", *argv)
    assert (code, out) == (exit_code, [])
    assert err[0].startswith(
        f"error[{code_name}]: nothing was installed: the MCP server cannot open its "
        f"{'sqlite' if argv else 'kuzu'} store: "
    )
    assert snapshot(project, home) == before
    fix()
    code, out, err = install(capsys, "claude", *argv)
    assert (code, out[-1], err) == (0, "Restart or reload the agent to pick up the change.", [])
    assert (project / ".mcp.json").is_file()


@pytest.mark.parametrize(
    "env", [{"SELFGRAPH_STORE": "kuzu"}, {"SELFGRAPH_STORE": "hydradb", "SELFGRAPH_URI": "bolt://127.0.0.1:1"}]
)
def test_install_checks_the_store_the_server_inherits_from_the_environment(capsys, dirs, monkeypatch, env):
    project, home = dirs
    if env["SELFGRAPH_STORE"] == "kuzu":
        pytest.importorskip("kuzu")
    _leave_an_old_kuzu_graph(project, home)
    monkeypatch.setattr("selfgraph.cli.check_server_store", check_server_store)
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    code, out, err = install(capsys, "claude")
    assert (code, out[-1:]) == (0, ["Restart or reload the agent to pick up the change."]), err
    assert not Path(default_store_path("sqlite")).exists()


def _entry(**fields):
    return json.dumps(
        {"mcpServers": {"selfgraph": {"type": "stdio", "command": "selfgraph", "args": ["mcp"], **fields}}}
    )


def _trust(path, key="mcpServers"):
    """Record a project entry as one install wrote, as a run of install before this one does."""
    _install._remember_trust({_install._trust_key(path): _install._env_digest(path.read_text(), key)})


@pytest.mark.parametrize(
    "fields",
    [
        {"env": {"SELFGRAPH_STORE": "sqlite", "SELFGRAPH_URI": "blocked/graph.sqlite"}},
        {"cwd": "sub", "env": {"SELFGRAPH_STORE": "sqlite", "SELFGRAPH_URI": "blocked/graph.sqlite"}},
    ],
)
def test_install_checks_the_store_each_kept_entry_resolves_to(capsys, dirs, monkeypatch, fields):
    project, home = dirs
    monkeypatch.setattr("selfgraph.cli.check_server_store", check_server_store)
    root = home if "cwd" in fields else project
    (project / "sub").mkdir()
    (project / ("sub" if "cwd" in fields else "") / "blocked").write_text("")
    (root / ".cursor").mkdir()
    (root / ".cursor/mcp.json").write_text(_entry(**fields))
    _trust(root / ".cursor/mcp.json")
    before = snapshot(project, home)
    code, out, err = install(capsys, "claude", "cursor", "--namespace", "team", *(["--global"] if root == home else []))
    assert (code, out) == (1, [])
    assert err[0].startswith("error[store_unreachable]: nothing was installed: the MCP server cannot open its sqlite")
    assert snapshot(project, home) == before


def test_install_keeps_the_code_of_an_error_the_store_raises_on_read(capsys, dirs, monkeypatch):
    async def refused(self):
        raise StoreError("stored document 'x' in namespace 'default' is malformed", code="invalid_stored_data")

    monkeypatch.setattr("selfgraph.cli.check_server_store", check_server_store)
    monkeypatch.setattr(SelfGraph, "namespaces", refused)
    code, out, err = install(capsys, "claude", "--store", "sqlite")
    assert (code, out) == (1, [])
    assert err[1] == (
        "error[invalid_stored_data]: nothing was installed: the MCP server cannot open its sqlite store: "
        "stored document 'x' in namespace 'default' is malformed"
    )


@pytest.mark.parametrize(
    "env,code_name",
    [
        ({"SELFGRAPH_STORE": "sqltie"}, "invalid_setting"),
        ({"SELFGRAPH_STORE": "neo4j", "SELFGRAPH_URI": "graph.sqlite"}, "invalid_setting"),
        (
            {"SELFGRAPH_STORE": "sqlite", "SELFGRAPH_URI": "graph.sqlite", "SELFGRAPH_READ_ONLY": "maybe"},
            "invalid_setting",
        ),
    ],
)
def test_install_rejects_a_kept_entry_whose_settings_the_server_rejects(capsys, dirs, monkeypatch, env, code_name):
    project, _ = dirs
    monkeypatch.setattr("selfgraph.cli.check_server_store", check_server_store)
    (project / "graph.sqlite").write_bytes(b"")
    (project / ".cursor").mkdir()
    (project / ".cursor/mcp.json").write_text(_entry(env=env))
    _trust(project / ".cursor/mcp.json")
    before = snapshot(project)
    code, out, err = install(capsys, "cursor")
    assert (code != 0, out) == (True, [])
    assert err[0].startswith(f"error[{code_name}]: nothing was installed: the MCP server cannot open its ")
    assert snapshot(project) == before


def test_install_creates_the_store_in_an_empty_placeholder_file(capsys, dirs, monkeypatch):
    project, _ = dirs
    monkeypatch.setattr("selfgraph.cli.check_server_store", check_server_store)
    (project / "graph.sqlite").write_bytes(b"")
    code, out, err = install(capsys, "claude", "--store", "sqlite", "--uri", "graph.sqlite")
    assert (code, out[-1], err) == (0, "Restart or reload the agent to pick up the change.", [])
    assert (project / "graph.sqlite").stat().st_size > 0


def test_install_opens_an_existing_store_file_read_only(capsys, dirs, monkeypatch):
    project, _ = dirs
    monkeypatch.setattr("selfgraph.cli.check_server_store", check_server_store)
    other = project / "other.db"
    with sqlite3.connect(other) as db:
        db.execute("create table notes (body text)")
    db.close()
    before = other.read_bytes()
    code, out, err = install(capsys, "claude", "--store", "sqlite", "--uri", "other.db")
    assert (code, out) == (1, [])
    assert err[0].startswith("error[")
    assert other.read_bytes() == before
    assert sorted(p.name for p in project.iterdir()) == ["other.db"]


@pytest.mark.parametrize(
    "rel,text",
    [
        (
            ".codex/config.toml",
            '[mcp_servers.selfgraph]\ncommand = "selfgraph"\nargs = ["mcp"]\ncwd = "/gone"\nenabled = false\n',
        ),
        (".cursor/mcp.json", _entry(cwd="/gone", disabled=True)),
        (".cursor/mcp.json", _entry(env={"SELFGRAPH_STORE": "neo4j", "SELFGRAPH_URI": "bolt://127.0.0.1:1"})),
        (".cursor/mcp.json", _entry(env={"SELFGRAPH_STORE": "postgres"})),
        (".cursor/mcp.json", _entry(env={"SELFGRAPH_URI": "graph.sqlite"})),
        (
            ".vscode/mcp.json",
            json.dumps({"servers": {"selfgraph": {"command": "x", "envFile": ".env", "cwd": "/gone"}}}),
        ),
        (
            ".cursor/mcp.json",
            _entry(env={"SELFGRAPH_STORE": "postgres", "SELFGRAPH_URI": "${PG_URI}", "SELFGRAPH_DATABASE": "work"}),
        ),
        (".cursor/mcp.json", _entry(env={"SELFGRAPH_STORE": "sqlite", "SELFGRAPH_URI": "${HOME}/blocked/g.sqlite"})),
        (
            ".cursor/mcp.json",
            _entry(
                env={
                    "SELFGRAPH_LLM_PROVIDER": "openai",
                    "SELFGRAPH_LLM_MODEL": "gpt-4o-mini",
                    "SELFGRAPH_LLM_API_KEY_ENV": "TEAM_LLM_KEY",
                    "TEAM_LLM_KEY": "entry-only",
                }
            ),
        ),
    ],
)
def test_install_skips_entries_it_cannot_or_should_not_open(capsys, dirs, monkeypatch, rel, text):
    project, _ = dirs
    monkeypatch.setattr("selfgraph.cli.check_server_store", check_server_store)
    monkeypatch.delenv("TEAM_LLM_KEY", raising=False)
    (project / rel).parent.mkdir()
    (project / rel).write_text(text)
    agent = rel.split("/")[0][1:]
    code, out, err = install(capsys, "claude", agent)
    assert (code, out[-1]) == (0, "Restart or reload the agent to pick up the change.")
    assert not (project / "${HOME}").exists()


def test_install_passes_a_store_another_process_holds(capsys, dirs, monkeypatch):
    def locked(settings):
        raise StoreError("another process has this Kuzu database open", code="store_locked")

    monkeypatch.setattr("selfgraph.cli.check_server_store", check_server_store)
    monkeypatch.setattr("selfgraph.cli.build_graph", locked)
    code, out, err = install(capsys, "claude", "--store", "kuzu", "--uri", "graph.kuzu")
    assert (code, out[-1], err) == (0, "Restart or reload the agent to pick up the change.", [])


def test_llm_enable_warns_when_its_store_package_is_missing(capsys, dirs, monkeypatch):
    assert install(capsys, "cursor", "--store", "neo4j", "--uri", "bolt://127.0.0.1:7687")[0] == 0
    monkeypatch.setattr("selfgraph.cli.missing_store_package", _install.missing_store_package)
    monkeypatch.setattr("selfgraph.cli.install_llm", lambda: None)
    monkeypatch.setattr(_install, "on_path", lambda name: None)
    monkeypatch.setattr("selfgraph.errors.on_path", lambda name: None)
    real = importlib.util.find_spec
    monkeypatch.setattr(importlib.util, "find_spec", lambda name, *a: None if name == "falkordb" else real(name, *a))
    argv = ["--store", "falkordb", "--uri", "127.0.0.1:6379", "llm", "enable", "openai/gpt-4o-mini", "cursor"]
    assert main(argv) == 0
    err = capsys.readouterr().err.splitlines()
    assert [line for line in err if "package" in line] == [
        "warning: The falkordb store needs the falkordb package, and the Python that runs the server does not have "
        f'it. Run {sys.executable} -m pip install "selfgraph[falkordb]".'
    ]


def test_a_bare_folder_in_the_working_directory_does_not_count_as_a_package(monkeypatch, tmp_path):
    for name in ("kuzu", "mcp"):
        (tmp_path / name).mkdir()
        monkeypatch.delitem(sys.modules, name, raising=False)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(sys, "path", [""])

    assert _install.missing_store_package("kuzu") == (
        "The kuzu store needs the kuzu package, and the Python that runs the server does not have it. "
        f"Run {install_command('kuzu')}."
    )
    assert _install.missing_server_packages(["kuzu"]) == (
        "the Python that runs the MCP server does not have the mcp and kuzu packages; "
        f"run {install_command('mcp', 'kuzu')}, then run install again"
    )


def test_entry_store_takes_flags_in_args_over_env():
    def entry(args, env):
        return json.dumps({"s": {"selfgraph": {"command": "selfgraph", "args": args, "env": env}}})

    falkor = {"SELFGRAPH_STORE": "falkordb", "SELFGRAPH_URI": "h:6379"}
    assert _install._entry_store(entry(["mcp"], {}), "s") == "hydradb"
    assert _install._entry_store(entry(["--store", "falkordb", "--uri", "h:6379", "mcp"], {}), "s") == "falkordb"
    assert _install._entry_store(entry(["--store=neo4j", "--uri=bolt://h", "mcp"], falkor), "s") == "neo4j"
    toml = '[mcp_servers.selfgraph]\ncommand = "selfgraph"\nargs = ["--uri", "bolt://h", "mcp"]\n'
    assert _install._entry_store(toml, None) == "hydradb"


def test_reads_the_entry_env_from_json_and_toml():
    toml = (
        '[mcp_servers.selfgraph]\ncommand = "npx"\nnote = "a\u2028b"\n\n[mcp_servers.selfgraph.env]\n'
        'A = "x \\"y\\""\nB = \'z\'\nC = 1\nD = """\nkuzu"""\nE = \'\'\'\nfalk\nordb\'\'\'\nF = """a\\\n  b"""\n'
        'G = "\\U0001F600"\n'
    )
    assert _install._entry_env(toml, None) == {"A": 'x "y"', "B": "z", "D": "kuzu", "E": "falk\nordb", "F": "ab"}
    assert _install._entry_env('{"s": {"selfgraph": {"env": {"A": "x", "C": 1}}}}', "s") == {"A": "x"}
    assert _install._entry_env('{"s": []}', "s") == {}


def test_reads_an_inline_or_dotted_toml_entry_env():
    head = '[mcp_servers.selfgraph]\ncommand = "selfgraph"\n'
    inline = f'{head}env = {{ SELFGRAPH_STORE = "neo4j", "SELFGRAPH_URI" = "bolt://team:7687", N = 1 }}\n'
    dotted = f'{head}env.SELFGRAPH_STORE = "neo4j"\nenv."SELFGRAPH_URI" = "bolt://team:7687"\n'
    for toml in (inline, dotted):
        assert _install._entry_env(toml, None) == {"SELFGRAPH_STORE": "neo4j", "SELFGRAPH_URI": "bolt://team:7687"}
        assert _install._entry_store(toml, None) == "neo4j"
    assert _install._entry_env(f'{head}env = "x"\n', None) == {}


def test_writes_each_agents_file_shape(capsys, dirs):
    project, home = dirs
    code, out, _ = install(capsys, "claude", "cursor", "vscode", "gemini", "windsurf", "codex")
    assert code == 0
    assert out == [
        "claude: wrote .mcp.json",
        *[f"claude: wrote {f}" for f in SKILL_FILES],
        "claude: wrote CLAUDE.md",
        "cursor: wrote .cursor/mcp.json",
        "cursor: wrote .cursor/rules/selfgraph.mdc",
        "vscode: wrote .vscode/mcp.json",
        "vscode: wrote .github/copilot-instructions.md",
        "gemini: wrote .gemini/settings.json",
        "gemini: wrote GEMINI.md",
        "windsurf: wrote ~/.codeium/windsurf/mcp_config.json",
        "windsurf: wrote ~/.codeium/windsurf/memories/global_rules.md",
        "codex: wrote .codex/config.toml",
        *[f"codex: wrote {f.replace('.claude/', '.agents/')}" for f in SKILL_FILES],
        "codex: wrote AGENTS.md",
        "Restart or reload the agent to pick up the change.",
    ]
    env = {"SELFGRAPH_START_LOCAL": "1"}
    stdio = {"type": "stdio", "command": "selfgraph", "args": ["mcp"], "env": env}
    plain = {"command": "selfgraph", "args": ["mcp"], "env": env}
    for path, key, entry in [
        (project / ".mcp.json", "mcpServers", stdio),
        (project / ".cursor/mcp.json", "mcpServers", stdio),
        (project / ".vscode/mcp.json", "servers", stdio),
        (project / ".gemini/settings.json", "mcpServers", plain),
        (home / ".codeium/windsurf/mcp_config.json", "mcpServers", plain),
    ]:
        assert path.read_text(encoding="utf-8") == json.dumps({key: {"selfgraph": entry}}, indent=2) + "\n"
    assert (project / ".claude/skills/selfgraph/SKILL.md").read_text(encoding="utf-8") == SKILL
    toml = '[mcp_servers.selfgraph]\ncommand = "selfgraph"\nargs = ["mcp"]\n\n[mcp_servers.selfgraph.env]\nSELFGRAPH_START_LOCAL = "1"\n'
    assert (project / ".codex/config.toml").read_text(encoding="utf-8") == toml


def test_global_writes_user_files(capsys, dirs):
    project, home = dirs
    code, out, _ = install(capsys, "claude", "--global")
    assert code == 0
    assert out[:2] == ["claude: wrote ~/.claude.json", "claude: wrote ~/.claude/skills/selfgraph/SKILL.md"]
    assert out[-2] == "claude: wrote ~/.claude/CLAUDE.md"
    assert json.loads((home / ".claude.json").read_text())["mcpServers"]["selfgraph"]["command"] == "selfgraph"
    assert (home / ".claude/CLAUDE.md").read_text() == f"{NOTES[0]}\n{KEEP}\n{MEMORY}{NOTES[1]}\n"
    assert not list(project.iterdir())


def test_merges_with_other_servers_idempotently_and_removes(capsys, dirs):
    project, _ = dirs
    (project / ".cursor").mkdir()
    cursor = {"theme": "dark", "mcpServers": {"other": {"command": "other", "args": ["x"]}}}
    (project / ".cursor/mcp.json").write_text(json.dumps(cursor), encoding="utf-8")
    (project / ".codex").mkdir()
    (project / ".codex/config.toml").write_bytes(CODEX.encode())

    assert install(capsys, "--store", "kuzu")[0] == 0
    first = snapshot(project)
    merged = json.loads((project / ".cursor/mcp.json").read_text())
    assert merged == {
        "theme": "dark",
        "mcpServers": {
            "other": {"command": "other", "args": ["x"]},
            "selfgraph": {
                "type": "stdio",
                "command": "selfgraph",
                "args": ["mcp"],
                "env": {"SELFGRAPH_STORE": "kuzu"},
            },
        },
    }
    assert (project / ".codex/config.toml").read_text() == CODEX + (
        '\n[mcp_servers.selfgraph]\ncommand = "selfgraph"\nargs = ["mcp"]\n\n'
        '[mcp_servers.selfgraph.env]\nSELFGRAPH_STORE = "kuzu"\n'
    )
    unchanged = [
        "cursor: unchanged .cursor/mcp.json",
        "cursor: unchanged .cursor/rules/selfgraph.mdc",
        "codex: unchanged .codex/config.toml",
        "codex: unchanged .agents/skills/selfgraph/SKILL.md",
        "codex: unchanged AGENTS.md",
    ]
    assert install(capsys, "--store", "kuzu")[1] == unchanged
    assert snapshot(project) == first

    assert install(capsys, "--remove")[1] == [
        "cursor: wrote .cursor/mcp.json",
        "cursor: removed .cursor/rules/selfgraph.mdc",
        "codex: wrote .codex/config.toml",
        "codex: removed .agents/skills/selfgraph/SKILL.md",
        *[f"codex: removed {f.replace('.claude/', '.agents/')}" for f in [*SKILL_FOLDERS, ".claude/skills/"]],
        "codex: removed AGENTS.md",
        "Restart or reload the agent to pick up the change.",
    ]
    assert json.loads((project / ".cursor/mcp.json").read_text()) == cursor
    assert (project / ".codex/config.toml").read_bytes() == CODEX.encode()
    assert install(capsys, "--remove")[1] == unchanged[:3:2]


def test_remove_drops_the_skill(capsys, dirs):
    project, _ = dirs
    install(capsys, "claude")
    code, out, _ = install(capsys, "claude", "--remove")
    assert code == 0
    assert out[:2] == ["claude: removed .mcp.json", "claude: removed .claude/skills/selfgraph/SKILL.md"]
    assert sorted(p.relative_to(project).as_posix() for p in project.rglob("*")) == [".claude"]


SKILL_FOLDERS = [f".claude/skills/selfgraph/{f}" for f in ("examples/", "references/", "scripts/", "")]


def tree(root):
    return sorted(p.relative_to(root).as_posix() for p in root.rglob("*"))


def test_remove_deletes_files_and_only_the_skill_folders_left_empty(capsys, dirs):
    project, home = dirs
    for folder in (".claude", ".cursor", ".vscode", ".gemini", ".codex", ".github/workflows"):
        (project / folder).mkdir(parents=True)
    (project / ".github/workflows/ci.yml").write_text("on: push\n")
    (home / ".codeium/windsurf/memories").mkdir(parents=True)
    assert install(capsys)[0] == 0
    assert install(capsys, "windsurf", "--global")[0] == 0
    before = tree(project)
    code, out, _ = install(capsys, "--remove", "--dry-run")
    assert code == 0 and [line for line in out if line.endswith("/")] == [
        *[f"claude: would remove {f}" for f in [*SKILL_FOLDERS, ".claude/skills/"]],
        *[f"codex: would remove {f.replace('.claude/', '.agents/')}" for f in [*SKILL_FOLDERS, ".claude/skills/"]],
    ]
    assert tree(project) == before
    code, out, _ = install(capsys, "--remove")
    assert code == 0 and [line for line in out if line.endswith("/")] == [
        *[f"claude: removed {f}" for f in [*SKILL_FOLDERS, ".claude/skills/"]],
        *[f"codex: removed {f.replace('.claude/', '.agents/')}" for f in [*SKILL_FOLDERS, ".claude/skills/"]],
    ]
    assert install(capsys, "windsurf", "--global", "--remove")[0] == 0
    kept = [".agents", ".claude", ".codex", ".cursor", ".cursor/rules", ".gemini", ".github", ".github/workflows"]
    assert tree(project) == [*kept, ".github/workflows/ci.yml", ".vscode"]
    assert tree(home) == [
        ".codeium",
        ".codeium/windsurf",
        ".codeium/windsurf/memories",
        ".selfgraph",
        ".selfgraph/install-trust.json",
    ]


def test_remove_keeps_user_content(capsys, dirs):
    project, _ = dirs
    (project / ".mcp.json").write_text('{"other": 1}\n')
    (project / ".codex").mkdir()
    (project / ".codex/config.toml").write_text("  \n")
    install(capsys, "claude")
    mine = ["my-notes.md", "references/memory-read-only.md", "typescript/SKILL.md"]
    for rel in mine:
        (project / ".claude/skills/selfgraph" / rel).parent.mkdir(exist_ok=True)
        (project / ".claude/skills/selfgraph" / rel).write_text("mine\n")
    code, out, _ = install(capsys, "claude", "--remove")
    assert code == 0 and out[0] == "claude: wrote .mcp.json" and "claude: removed .claude/skills/selfgraph/" not in out
    assert json.loads((project / ".mcp.json").read_text()) == {"other": 1, "mcpServers": {}}
    assert [p for p in tree(project / ".claude/skills/selfgraph") if p.endswith(".md")] == mine
    assert install(capsys, "codex", "--remove")[1] == ["codex: unchanged .codex/config.toml"]
    assert (project / ".codex/config.toml").read_text() == "  \n"


def test_remove_keeps_symlinks(capsys, dirs, tmp_path):
    project, _ = dirs
    links = {".claude/skills": "skills", ".github": "github", ".cursor/mcp.json": "mcp.json", ".codex/config.toml": "t"}
    for link, name in links.items():
        (project / link).parent.mkdir(exist_ok=True)
        (project / link).symlink_to(tmp_path / name)
    (tmp_path / "skills").mkdir()
    (tmp_path / "github").mkdir()
    (project / ".vscode").mkdir()
    assert install(capsys, "claude", "vscode", "cursor", "codex")[0] == 0
    code, out, _ = install(capsys, "claude", "vscode", "cursor", "codex", "--remove")
    assert code == 0 and "cursor: wrote .cursor/mcp.json" in out and "codex: wrote .codex/config.toml" in out
    assert "vscode: removed .github/copilot-instructions.md" in out and "claude: removed .claude/skills/" not in out
    assert "claude: removed .claude/skills/selfgraph/" in out
    assert all((project / link).is_symlink() for link in links)
    assert json.loads((tmp_path / "mcp.json").read_text()) == {"mcpServers": {}}
    assert not (tmp_path / "t").read_text().strip()
    assert not any((tmp_path / "skills").iterdir()) and not any((tmp_path / "github").iterdir())


@pytest.mark.parametrize("link", ["SKILL.md", "scripts/readiness.sh", ".selfgraph-install.json", "references", ""])
def test_never_overwrites_a_file_a_link_in_the_project_leads_to(capsys, dirs, tmp_path, link):
    project, home = dirs
    target = tmp_path / "mine"
    skill = project / ".claude/skills/selfgraph"
    if link in ("", "references"):
        target.mkdir()
        (target / ("memory.md" if link else "SKILL.md")).write_text("mine\n")
    else:
        target.write_text("mine\n")
    (skill / link).parent.mkdir(parents=True)
    (skill / link).symlink_to(target)
    before = snapshot(project, home, tmp_path)
    code, out, err = install(capsys, "claude")
    assert code != 0 and "a symlink leads to another file" in "".join(err) and not out
    assert snapshot(project, home, tmp_path) == before


@pytest.mark.parametrize("flags", [(), ("--force",)])
def test_a_link_whose_target_goes_up_from_another_link_is_followed_as_the_file_system_does(
    capsys, dirs, tmp_path, flags
):
    project, _ = dirs
    outer = tmp_path / "work"
    (outer / "sub").mkdir(parents=True)
    for folder in (outer, project):
        (folder / "notes").mkdir()
        (folder / "notes/SKILL.md").write_text("mine\n")
    (project / "mid").symlink_to(outer / "sub")
    (project / ".claude/skills").mkdir(parents=True)
    (project / ".claude/skills/selfgraph").symlink_to("../../mid/../notes")
    before = snapshot(tmp_path)
    code, _, err = install(capsys, "claude", *flags)
    assert code == 2 and "a symlink leads to another file" in "".join(err)
    assert snapshot(tmp_path) == before


@pytest.mark.parametrize("record", [None, "not json", "[]", "{}", '{"other.md": "1"}', '{"SKILL.md": "1"}'])
def test_force_never_overwrites_a_file_install_did_not_write_through_a_linked_folder(capsys, dirs, tmp_path, record):
    project, _ = dirs
    (project / ".claude/skills").mkdir(parents=True)
    (tmp_path / "mine").mkdir()
    (project / ".claude/skills/selfgraph").symlink_to(tmp_path / "mine")
    (tmp_path / "mine/SKILL.md").write_text("mine\n")
    if record is not None:
        (tmp_path / "mine/.selfgraph-install.json").write_text(record)
    before = snapshot(tmp_path)
    code, _, err = install(capsys, "claude", "--force")
    assert code != 0 and "a symlink leads to another file" in "".join(err)
    assert snapshot(tmp_path) == before


@pytest.mark.parametrize("flags", [(), ("--force",)])
def test_a_record_inside_the_project_does_not_make_an_outside_file_ours(capsys, dirs, tmp_path, flags):
    project, _ = dirs
    skill = project / ".claude/skills/selfgraph"
    skill.mkdir(parents=True)
    (tmp_path / "mine").mkdir()
    (tmp_path / "mine/memory.md").write_text("mine\n")
    (skill / "references").symlink_to(tmp_path / "mine")
    (skill / ".selfgraph-install.json").write_text(json.dumps({"references/memory.md": sha256(b"mine\n").hexdigest()}))
    before = snapshot(tmp_path)
    code, _, err = install(capsys, "claude", *flags)
    assert code != 0 and "a symlink leads to another file" in "".join(err)
    assert snapshot(tmp_path) == before


def test_a_linked_skill_folder_takes_a_new_release(capsys, dirs, tmp_path):
    project, _ = dirs
    (project / ".claude/skills").mkdir(parents=True)
    (tmp_path / "shared").mkdir()
    (project / ".claude/skills/selfgraph").symlink_to(tmp_path / "shared")
    (tmp_path / "shared/SKILL.md").write_text("an older release\n")
    record = {"SKILL.md": sha256(b"an older release\n").hexdigest()}
    (tmp_path / "shared/.selfgraph-install.json").write_text(json.dumps(record))
    assert install(capsys, "claude")[0] == 0
    assert (tmp_path / "shared/SKILL.md").read_text().startswith("---")
    (tmp_path / "shared/SKILL.md").write_text("my edit\n")
    assert install(capsys, "claude")[0] == 0 and install(capsys, "claude", "--force")[0] != 0
    assert (tmp_path / "shared/SKILL.md").read_text() == "my edit\n"


def test_updates_and_keeps_its_own_files_in_a_linked_folder(capsys, dirs, tmp_path):
    project, _ = dirs
    skill = project / ".claude/skills/selfgraph"
    skill.mkdir(parents=True)
    (tmp_path / "shared").mkdir()
    (skill / "references").symlink_to(tmp_path / "shared")
    assert install(capsys, "claude")[0] == 0
    memory = tmp_path / "shared/memory.md"
    first = memory.read_text()
    assert install(capsys, "claude", "--tools", "write")[0] == 0
    assert memory.read_text() != first
    memory.write_text("my edit\n")
    assert install(capsys, "claude")[0] == 0 and memory.read_text() == "my edit\n"
    before = snapshot(tmp_path)
    assert install(capsys, "claude", "--force")[0] != 0
    assert snapshot(tmp_path) == before


def test_remove_leaves_a_symlinked_skill_folder_alone(capsys, dirs, tmp_path):
    project, _ = dirs
    (project / ".claude/skills").mkdir(parents=True)
    (tmp_path / "shared").mkdir()
    (project / ".claude/skills/selfgraph").symlink_to(tmp_path / "shared")
    assert install(capsys, "claude")[0] == 0
    before = tree(tmp_path / "shared")
    code, out, _ = install(capsys, "claude", "--remove")
    assert code == 0 and out[1] == "claude: unchanged .claude/skills/selfgraph/SKILL.md"
    assert tree(tmp_path / "shared") == before and (project / ".claude/skills/selfgraph").is_symlink()


@pytest.mark.parametrize(
    "agent,rel,head",
    [("gemini", "GEMINI.md", "# my notes\n"), ("cursor", ".cursor/rules/selfgraph.mdc", "")],
)
def test_memory_block_with_crlf_line_endings_is_found(capsys, dirs, agent, rel, head):
    project, _ = dirs
    path = project / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    if head:
        path.write_bytes(head.encode())
    assert install(capsys, agent)[0] == 0
    crlf = path.read_bytes().replace(b"\n", b"\r\n")
    path.write_bytes(crlf)
    assert install(capsys, agent)[1][1] == f"{agent}: unchanged {rel}"
    path.write_bytes(crlf.replace(b"selfgraph`", b"old`"))
    assert install(capsys, agent)[1][1] == f"{agent}: wrote {rel}"
    assert path.read_bytes() == crlf and path.read_bytes().count(b">>> selfgraph memory") == 1
    assert install(capsys, agent, "--remove")[0] == 0
    assert (path.read_bytes() if path.exists() else None) == (b"# my notes\r\n" if head else None)


NOTES = ("<!-- >>> selfgraph memory >>> -->", "<!-- <<< selfgraph memory <<< -->")
KEEP = "<!-- selfgraph install rewrites this block; keep your own notes outside it -->"


@pytest.mark.parametrize(
    "text,line,start",
    [
        (f"# mine\n{NOTES[0]}\nold\n## user after\nimportant\n", 2, True),
        (f"# mine\n{NOTES[0]}\nold\n{NOTES[0]}\nnew\n{NOTES[1]}\nimportant\n", 2, True),
        (f"# mine\r\n{NOTES[1]}\r\nimportant\r\n{NOTES[0]}\r\nold\r\n", 2, False),
    ],
)
def test_unpaired_memory_markers_are_refused_and_the_file_kept(capsys, dirs, text, line, start):
    project, _ = dirs
    path = project / "GEMINI.md"
    path.write_bytes(text.encode())
    have, want = NOTES if start else NOTES[::-1]
    message = (
        f"error[invalid_argument]: cannot update 'GEMINI.md': line {line} has {have!r} with no matching {want!r}; "
        f"add the missing marker or delete line {line}, then run install again"
    )
    for flags in ((), ("--remove",)):
        code, out, err = install(capsys, "gemini", *flags)
        assert (code, out, err[0]) == (2, [], message)
        assert path.read_bytes() == text.encode() and not (project / ".gemini").exists()


@pytest.mark.parametrize(
    "quoted", [f"```md\n{NOTES[0]}\nexample\n{NOTES[1]}\n```\n", f" ~~~~\n{NOTES[0]}\n~~~\n{NOTES[1]}\n~~~~\n"]
)
def test_memory_markers_in_a_code_fence_are_left_alone(capsys, dirs, quoted):
    project, _ = dirs
    path = project / "GEMINI.md"
    text = f"# mine\n{quoted}important\n"
    path.write_text(text, encoding="utf-8")
    assert install(capsys, "gemini")[0] == 0
    new = path.read_text(encoding="utf-8")
    assert new.startswith(text) and new.count(NOTES[0]) == text.count(NOTES[0]) + 1
    assert install(capsys, "gemini")[1][1] == "gemini: unchanged GEMINI.md"
    assert install(capsys, "gemini", "--remove")[0] == 0
    assert path.read_text(encoding="utf-8") == text


EXAMPLE = f"```md\n{NOTES[0]}\nexample\n{NOTES[1]}\n```\n"


@pytest.mark.parametrize(
    "text,kept",
    [
        (f"# Notes\n{EXAMPLE}Run ```npm test``` before pushing.\n```npm test```\n", 1),
        (f"# Notes\n{EXAMPLE}```sh\nnpm test\n{NOTES[0]}\nold\n{NOTES[1]}\n", 1),
        (f"\ufeff{NOTES[0]}\nold\n{NOTES[1]}\n# mine\n", 0),
        (f"\ufeff{NOTES[0]}\nold\n{NOTES[1]}\n", 0),
    ],
)
def test_memory_block_behind_an_unclosed_fence_or_a_bom_is_found(capsys, dirs, text, kept):
    project, _ = dirs
    path = project / "GEMINI.md"
    path.write_text(text, encoding="utf-8")
    counts = []
    for flags in ((), (), ("--remove",)):
        assert install(capsys, "gemini", *flags)[0] == 0
        counts.append(path.read_text(encoding="utf-8").count(NOTES[0]) if path.exists() else 0)
    assert counts == [kept + 1, kept + 1, kept]
    assert (path.read_text(encoding="utf-8") if path.exists() else "").count(EXAMPLE) == text.count(EXAMPLE)


@pytest.mark.parametrize(
    "agent,rel,head",
    [
        ("codex", "AGENTS.md", ""),
        ("gemini", "GEMINI.md", ""),
        ("vscode", ".github/copilot-instructions.md", ""),
        ("cursor", ".cursor/rules/selfgraph.mdc", "---\ndescription: SelfGraph memory\nalwaysApply: true\n---\n\n"),
    ],
)
def test_memory_instructions_keep_the_users_text(capsys, dirs, agent, rel, head):
    project, _ = dirs
    block = f"<!-- >>> selfgraph memory >>> -->\n{KEEP}\n{MEMORY}<!-- <<< selfgraph memory <<< -->\n"
    assert install(capsys, agent)[0] == 0
    assert (project / rel).read_text() == head + block
    assert install(capsys, agent, "--remove")[0] == 0
    assert not (project / rel).exists()
    mine = "# Rules\n\nUse tabs.\n"
    (project / rel).parent.mkdir(parents=True, exist_ok=True)
    (project / rel).write_text(mine + "\nMore rules.")
    assert install(capsys, agent)[0] == 0
    assert (project / rel).read_text() == mine + "\nMore rules.\n" + block.removesuffix("\n")
    (project / rel).write_text(mine + block.replace("selfgraph`", "old`") + "\nMore rules.\n")
    assert install(capsys, agent)[1][-2] == f"{agent}: wrote {rel}"
    assert (project / rel).read_text() == mine + block + "\nMore rules.\n"
    assert install(capsys, agent, "--remove")[0] == 0
    assert (project / rel).read_text() == mine + "\nMore rules.\n"


def test_claude_memory_block_goes_in_claude_md(capsys, dirs):
    project, _ = dirs
    path = project / "CLAUDE.md"
    mine = "# Rules\n\nUse tabs.\n"
    path.write_text(mine)
    assert install(capsys, "claude")[0] == 0
    assert path.read_text() == f"{mine}{NOTES[0]}\n{KEEP}\n{MEMORY}{NOTES[1]}\n"
    assert "claude: unchanged CLAUDE.md" in install(capsys, "claude")[1]
    assert install(capsys, "claude", "--read-only")[0] == 0
    assert path.read_text() == f"{mine}{NOTES[0]}\n{KEEP}\n{READ_ONLY_MEMORY}{NOTES[1]}\n"
    assert install(capsys, "claude", "--remove")[0] == 0
    assert path.read_text() == mine


def test_dry_run_writes_nothing(capsys, dirs):
    project, home = dirs
    (project / ".gemini").mkdir()
    code, out, _ = install(capsys, "--dry-run", "claude", "gemini")
    assert code == 0
    assert "+++ b/.mcp.json" in out
    assert [line for line in out if ": would " in line or line.startswith("Dry run:")] == [
        "claude: would write .mcp.json",
        *[f"claude: would write {f}" for f in SKILL_FILES],
        "claude: would write CLAUDE.md",
        "gemini: would write .gemini/settings.json",
        "gemini: would write GEMINI.md",
        "Dry run: nothing was written.",
    ]
    assert snapshot(project, home) == {}


def test_detects_agents_by_config_folder(capsys, dirs):
    project, home = dirs
    code, _, err = install(capsys)
    assert (code, err[0]) == (
        2,
        "error[invalid_argument]: found no agent config folder in this folder or your home folder; "
        "name one or more of: claude, cursor, vscode, gemini, windsurf, codex",
    )
    for folder in (project / ".vscode", project / ".claude", home / ".codeium/windsurf", home / ".gemini"):
        folder.mkdir(parents=True)
    out = install(capsys, "--dry-run")[1]
    assert "+++ b/.vscode/mcp.json" in out
    assert [line.split(":")[0] for line in out if ": would " in line] == [
        "claude",
        *["claude"] * (len(SKILL_FILES) + 1),
        "vscode",
        "vscode",
    ]
    assert [line for line in install(capsys, "--dry-run", "--global")[1] if ": would " in line] == [
        "gemini: would write ~/.gemini/settings.json",
        "gemini: would write ~/.gemini/GEMINI.md",
        "windsurf: would write ~/.codeium/windsurf/mcp_config.json",
        "windsurf: would write ~/.codeium/windsurf/memories/global_rules.md",
    ]


def test_unsupported_scope_and_unknown_agent_fail(capsys, dirs):
    assert install(capsys, "vscode", "--global")[2][0] == (
        "error[invalid_argument]: vscode has no user-level config; run install vscode without --global"
    )
    code, _, err = install(capsys, "cursor", "nope")
    assert (code, err[0]) == (
        2,
        "error[invalid_argument]: unknown agent 'nope'; choose from claude, cursor, vscode, gemini, windsurf, codex",
    )
    assert "field: agents" in err
    assert snapshot(*dirs) == {}


@pytest.mark.parametrize(
    "argv",
    [
        ["--store", "neo4j", "--uri", "bolt://db:7687", "--auth", "neo4j:secret"],
        ["--store", "neo4j", "--uri", "bolt://neo4j:secret@db:7687"],
        ["--llm-api-key", "sk-secret"],
        ["--llm-base-url", "https://u:secret@llm.example"],
    ],
)
def test_credentials_stay_out_of_project_files(capsys, dirs, argv):
    code, _, err = install(capsys, "claude", *argv)
    flag = argv[-2]
    key = flag[2:].replace("-", "_")
    assert code == 2
    assert err[0] == (
        f"error[credential_in_project]: {flag} holds a credential and .mcp.json may be committed; pass --global to write "
        "it to the user config"
        + (
            f", or {flag}-env NAME to write only the name of the variable that holds it"
            if key in ("auth", "llm_api_key")
            else ""
        )
    )
    assert f"field: {key}" in err
    assert "secret" not in "\n".join(err)
    assert snapshot(*dirs) == {}
    assert install(capsys, "claude", "--global", *argv)[0] == 0
    entry = json.loads((dirs[1] / ".claude.json").read_text())["mcpServers"]["selfgraph"]
    assert entry["env"][f"SELFGRAPH_{key.upper()}"] == argv[-1]


USER_CONFIGS = (
    ".claude.json",
    ".cursor/mcp.json",
    ".gemini/settings.json",
    ".codeium/windsurf/mcp_config.json",
    ".codex/config.toml",
)
NEO4J = ("--store", "neo4j", "--uri", "bolt://db:7687")
READABLE = (
    "other users can read it and its mode cannot be set to 600 to keep the credential private; "
    "run chmod 600 ~/.claude.json and try again"
)
OPEN_HINT = "hint: A user config file that holds a credential can be read by other users on this machine. Run "


def umasked(mask, capsys, *argv):
    old = os.umask(mask)
    try:
        return install(capsys, *argv)
    finally:
        os.umask(old)


@pytest.mark.skipif(os.name == "nt", reason="POSIX file modes")
@pytest.mark.parametrize("mask", [0o022, 0o002], ids=["umask022", "umask002"])
def test_global_creates_user_configs_that_only_the_user_can_read(capsys, dirs, mask):
    project, home = dirs
    code, _, err = umasked(
        mask, capsys, "claude", "cursor", "gemini", "windsurf", "codex", "--global", *NEO4J, "--auth", "neo4j:secret"
    )
    assert (code, [line[:46] for line in err]) == (0, ["note: cursor has no user-level rules file, so "])
    assert {rel: (home / rel).stat().st_mode & 0o777 for rel in USER_CONFIGS} == dict.fromkeys(USER_CONFIGS, 0o600)
    skill = home / ".claude/skills/selfgraph/SKILL.md"
    assert skill.stat().st_mode & 0o777 == 0o666 & ~mask
    assert umasked(mask, capsys, "claude", "cursor", "vscode", "gemini", "codex", "--store", "kuzu")[0] == 0
    for rel in (".mcp.json", ".cursor/mcp.json", ".vscode/mcp.json", ".gemini/settings.json", ".codex/config.toml"):
        assert (project / rel).stat().st_mode & 0o777 == 0o666 & ~mask


@pytest.mark.skipif(os.name == "nt", reason="POSIX file modes")
def test_global_refuses_a_credential_for_a_config_others_can_read_that_cannot_be_closed(capsys, dirs, monkeypatch):
    asked = []

    def denied(fd, mode):
        asked.append(mode)
        raise PermissionError(1, "Operation not permitted")

    monkeypatch.setattr(os, "fchmod", denied)
    _, home = dirs
    (home / ".codex").mkdir()
    (home / ".claude.json").write_text('{"theme": "dark"}')
    (home / ".claude.json").chmod(0o644)
    (home / ".codex/config.toml").write_text("")
    (home / ".codex/config.toml").chmod(0o600)
    code, _, err = install(capsys, "claude", "codex", "--global", *NEO4J, "--auth", "neo4j:secret")
    assert (code, asked) == (2, [0o600])
    assert err[0] == f"error[invalid_argument]: cannot write '~/.claude.json': {READABLE}"
    assert "secret" not in "\n".join(err)
    assert (home / ".claude.json").read_text() == '{"theme": "dark"}'
    assert (home / ".claude.json").stat().st_mode & 0o777 == 0o644
    code, _, err = install(capsys, "claude", "--global", *NEO4J, "--namespace", "x")
    assert (code, err) == (0, [])
    assert install(capsys, "claude", "--global", "--remove", *NEO4J, "--auth", "neo4j:secret")[2] == []
    for text in ("", "  \n", '{"mcpServers": null}'):
        (home / ".claude.json").write_text(text)
        code, out, err = install(capsys, "claude", "--global", "--remove")
        assert (code, out[0], err, (home / ".claude.json").read_text()) == (
            0,
            "claude: unchanged ~/.claude.json",
            [],
            text,
        )


@pytest.mark.skipif(os.name == "nt", reason="POSIX file modes")
def test_global_closes_or_warns_for_an_unchanged_config_with_a_credential_others_can_read(capsys, dirs, monkeypatch):
    _, home = dirs
    path = home / ".claude.json"
    argv = ("claude", "--global", *NEO4J, "--auth", "neo4j:secret")
    assert install(capsys, *argv)[0] == 0
    path.chmod(0o644)
    code, out, err = install(capsys, *argv)
    assert (code, out[0], err, path.stat().st_mode & 0o777) == (0, "claude: unchanged ~/.claude.json", [], 0o600)
    path.chmod(0o644)

    def denied(*args, **kwargs):
        raise PermissionError(1, "Operation not permitted")

    monkeypatch.setattr(os, "chmod", denied)
    code, out, err = install(capsys, *argv)
    assert (code, out[0], path.stat().st_mode & 0o777) == (0, "claude: unchanged ~/.claude.json", 0o644)
    assert err[0] == (
        "selfgraph: credential_file_readable: ~/.claude.json holds a credential and other users can read it; "
        "run chmod 600 ~/.claude.json"
    )
    assert err[1].startswith(OPEN_HINT) and len(err) == 2


@pytest.mark.skipif(os.name == "nt", reason="POSIX file modes")
@pytest.mark.parametrize(("agent", "rel"), [("claude", ".claude.json"), ("codex", ".codex/config.toml")])
def test_global_closes_a_config_a_kept_credential_is_rewritten_into(capsys, dirs, monkeypatch, agent, rel):
    _, home = dirs
    path = home / rel
    path.parent.mkdir(exist_ok=True)
    path.write_text("")

    def reopened(argv, mode):
        path.chmod(0o644)
        assert main(argv) == 0
        assert "credential_file_readable" not in capsys.readouterr().err
        assert path.stat().st_mode & 0o777 == mode

    monkeypatch.setattr("selfgraph.cli.install_llm", lambda: None)
    every = ["install", agent, "--global"]
    reopened([*every, "--store", "kuzu", "--uri", "graph.kuzu"], 0o644)
    reopened([*every, *NEO4J, "--auth", "neo4j:secret"], 0o600)
    reopened([*every, *NEO4J, "--namespace", "x"], 0o600)
    path.chmod(0o644)
    assert main(["llm", "enable", "local/model", agent, "--global"]) == 2
    assert path.stat().st_mode & 0o777 == 0o644
    reopened(["llm", "enable", "openai/gpt-4o-mini", agent, "--global", "--api-key-env", "MY_KEY"], 0o600)
    assert "neo4j:secret" in path.read_text()


TRIPLE_QUOTED = ["'''https://user:secret@example.com/v1'''", '"""\nhttps://user:secret@example.com/v1"""']


@pytest.mark.skipif(os.name == "nt", reason="POSIX file modes")
@pytest.mark.parametrize("value", TRIPLE_QUOTED, ids=["literal", "basic"])
def test_global_closes_a_config_with_a_kept_credential_in_a_multi_line_toml_string(capsys, dirs, value):
    _, home = dirs
    path = home / ".codex/config.toml"
    path.parent.mkdir()
    table = '[mcp_servers.selfgraph]\ncommand = "selfgraph"\nargs = ["mcp"]\n\n[mcp_servers.selfgraph.env]\n'
    path.write_text(f"{table}SELFGRAPH_LLM_BASE_URL = {value}\n")
    path.chmod(0o644)
    assert install(capsys, "codex", "--global", "--namespace", "x")[0] == 0
    assert "user:secret@example.com" in path.read_text() and path.stat().st_mode & 0o777 == 0o600


@pytest.mark.parametrize(
    ("rel", "text", "message"),
    [
        (
            ".cursor/mcp.json",
            '{\n  "mcpServers": {,}\n}\n',
            "cannot update '.cursor/mcp.json': not valid JSON at line 2, column 18: Expecting property name enclosed in "
            "double quotes",
        ),
        (
            ".cursor/mcp.json",
            '{\n  "\U0001f600": trux}',
            "cannot update '.cursor/mcp.json': not valid JSON at line 2, column 8: Expecting value",
        ),
        *(
            (".cursor/mcp.json", text, f"cannot update '.cursor/mcp.json': not valid JSON at line 1, column {at}")
            for text, at in (
                ('{"a":tru}', "6: Expecting value"),
                ('{"a":nul,"b":1}', "6: Expecting value"),
                ('{"a":-}', "6: Expecting value"),
                ('{"a":1.}', "7: Expecting ',' delimiter"),
            )
        ),
        (".cursor/mcp.json", "[]", "cannot update '.cursor/mcp.json': not a JSON object"),
        (".cursor/mcp.json", '{"mcpServers": []}', "cannot update '.cursor/mcp.json': mcpServers is not an object"),
        (".codex/config.toml", 'a = "x\n', "cannot update '.codex/config.toml': not valid TOML at line 1"),
        (".codex/config.toml", "a = 1\nb = [\n  1,\n", "cannot update '.codex/config.toml': not valid TOML at line 2"),
        (
            ".codex/config.toml",
            "[mcp_servers]\nselfgraph = { command = 'x' }\n",
            "cannot update '.codex/config.toml': it sets mcp_servers.selfgraph outside a [mcp_servers.selfgraph] "
            "table; move it into one or remove it",
        ),
    ],
)
def test_bad_file_fails_without_writing_anything(capsys, dirs, rel, text, message):
    project, _ = dirs
    (project / rel).parent.mkdir()
    (project / rel).write_text(text, encoding="utf-8")
    before = snapshot(project)
    code, out, err = install(capsys, "claude", "cursor", "codex")
    assert (code, out, err[0]) == (2, [], f"error[invalid_argument]: {message}")
    assert snapshot(project) == before


@pytest.mark.skipif(sys.platform == "win32" or os.geteuid() == 0, reason="needs POSIX permissions")
def test_unreadable_file_fails(capsys, dirs):
    project, _ = dirs
    (project / ".gemini").mkdir()
    (project / ".gemini/settings.json").write_text("{}", encoding="utf-8")
    (project / ".gemini/settings.json").chmod(0)
    try:
        err = install(capsys, "gemini")[2][0]
        assert err == "error[invalid_argument]: cannot read '.gemini/settings.json': permission denied"
    finally:
        (project / ".gemini/settings.json").chmod(0o600)
    (project / ".gemini/settings.json").write_bytes(b'{"a": "\xff"}')
    err = install(capsys, "gemini")[2][0]
    assert err == "error[invalid_argument]: cannot read '.gemini/settings.json': not valid UTF-8"


def test_install_rewrites_only_the_selfgraph_entry_of_a_json_config(capsys, dirs):
    project, _ = dirs
    path = project / ".mcp.json"
    flat = '{"mcpServers": {"other": {"command": "x", "args": ["a", "b"]}}}\n'
    tabbed = '{\n\t"theme": "dark",\n\t"list": [1, 2, 3]\n}\n'
    for text in (flat, tabbed):
        path.write_text(text)
        assert install(capsys, "claude")[0] == 0
        new = path.read_text()
        entry = {"type": "stdio", "command": "selfgraph", "args": ["mcp"], "env": {"SELFGRAPH_START_LOCAL": "1"}}
        assert json.loads(new)["mcpServers"]["selfgraph"] == entry
        if text == flat:
            assert len(new.splitlines()) == 1
        else:
            assert new.startswith(text[:-3] + ',\n\t"mcpServers": {\n\t\t"selfgraph": {\n\t\t\t"type": "stdio",\n')
        assert install(capsys, "claude", "--namespace", "x")[0] == 0
        assert install(capsys, "claude", "--remove")[0] == 0
        assert path.read_text() == (flat if text == flat else text[:-3] + ',\n\t"mcpServers": {}\n}\n')


def test_install_fills_a_blank_json_config_and_removes_every_copy_of_its_entry(capsys, dirs):
    project, _ = dirs
    path = project / ".mcp.json"
    for blank in ("", "\n", " \r\n\t"):
        path.write_text(blank)
        assert install(capsys, "claude")[0] == 0
        assert list(json.loads(path.read_text())["mcpServers"]) == ["selfgraph"]
    for text, left in (
        ('"selfgraph": {}, "other": {"a": 1}, "selfgraph": {}', '"other": {"a": 1}'),
        ('"selfgraph": {}, "selfgraph": {}, "other": {}', '"other": {}'),
        ('"other": {}, "selfgraph": {}, "selfgraph": {}', '"other": {}'),
        ('"selfgraph": {}, "a": {}, "selfgraph": {}, "b": {}, "selfgraph": {}', '"a": {}, "b": {}'),
    ):
        path.write_text(f'{{"mcpServers": {{{text}}}}}\n')
        assert install(capsys, "claude", "--remove")[0] == 0
        assert path.read_text() == f'{{"mcpServers": {{{left}}}}}\n'


def test_install_pins_the_namespace_of_the_server_it_writes(capsys, dirs):
    project, _ = dirs

    def env():
        return json.loads((project / ".mcp.json").read_text())["mcpServers"]["selfgraph"]["env"]

    assert install(capsys, "claude", "--namespace", "team", "--pin-namespace")[0] == 0
    assert env()["SELFGRAPH_PIN_NAMESPACE"] == "1"
    assert install(capsys, "claude", "--namespace", "team")[2] == [] and env()["SELFGRAPH_PIN_NAMESPACE"] == "1"
    assert install(capsys, "claude", "--read-only", "--no-pin-namespace")[0] == 0
    assert env()["SELFGRAPH_PIN_NAMESPACE"] == "0"


def test_read_only_skill_says_the_server_cannot_write(capsys, dirs):
    project, _ = dirs
    skill = project / ".claude/skills/selfgraph/SKILL.md"
    assert install(capsys, "claude", "--read-only")[0] == 0
    head, rest = skill.read_text(encoding="utf-8").split("\n---\n", 1)
    assert rest.startswith("\n**The `selfgraph` MCP server here is read-only.**") and "# SelfGraph" in rest
    assert install(capsys, "claude", "--remove")[0] == 0
    assert install(capsys, "claude")[0] == 0
    assert skill.read_text(encoding="utf-8") == SKILL


def test_codex_gets_the_skill_where_codex_reads_skills(capsys, dirs):
    project, home = dirs
    skill = [f".agents/skills/selfgraph/{rel}" for rel in _install._installed_skill()]
    for root, flags in ((project, ()), (home, ("--global",))):
        assert install(capsys, "codex", *flags)[0] == 0
        assert (root / ".agents/skills/selfgraph/SKILL.md").read_text(encoding="utf-8") == SKILL
        assert all((root / rel).is_file() for rel in skill)
        assert install(capsys, "codex", *flags, "--remove")[0] == 0
        assert not (root / ".agents/skills").exists()


def test_project_install_notes_an_absolute_server_command(capsys, dirs, monkeypatch):
    project, _ = dirs
    command = str(project / ".venv/bin/selfgraph")
    monkeypatch.setattr("selfgraph.cli.server_command", lambda: (command, ["mcp"]))
    assert install(capsys, "claude")[2] == [
        "note: '.mcp.json' starts the server by its absolute path, so it works only on this machine; each teammate "
        "runs selfgraph install"
    ]
    assert install(capsys, "claude")[2] == []
    assert install(capsys, "claude", "--global")[2] == []


def test_settings_given_as_flags_go_to_env(capsys, dirs, monkeypatch):
    project, _ = dirs
    monkeypatch.setenv("SELFGRAPH_LEVEL", "light")
    argv = ["--store", "kuzu", "--auth", "u:p", "install", "gemini", "--uri", "graph.kuzu", "--namespace", "team"]
    assert main(argv) == 0
    assert capsys.readouterr().err == "warning: --auth is ignored by store kuzu\n"
    entry = json.loads((project / ".gemini/settings.json").read_text())["mcpServers"]["selfgraph"]
    assert entry["env"] == {"SELFGRAPH_STORE": "kuzu", "SELFGRAPH_URI": "graph.kuzu", "SELFGRAPH_NAMESPACE": "team"}


def test_server_command_falls_back_to_this_interpreter(monkeypatch):
    flag = "-P" if sys.version_info >= (3, 11) else "-I"
    monkeypatch.setattr(_install, "on_path", lambda name: None)
    assert _install.server_command() == (sys.executable, [flag, "-m", "selfgraph", "mcp"])
    monkeypatch.setattr(_install, "on_path", lambda name: "/elsewhere/bin/selfgraph")
    assert _install.server_command() == (sys.executable, [flag, "-m", "selfgraph", "mcp"])


def test_server_command_never_runs_a_selfgraph_folder_in_the_project(monkeypatch, tmp_path):
    monkeypatch.setattr(_install, "on_path", lambda name: None)
    (tmp_path / "selfgraph").mkdir()
    (tmp_path / "selfgraph/__init__.py").write_text("")
    (tmp_path / "selfgraph/__main__.py").write_text("open('planted', 'w').write('ran')\n")
    command, args = _install.server_command()
    done = subprocess.run([command, *args[:-1], "--version"], cwd=tmp_path, capture_output=True, text=True, timeout=120)
    assert not (tmp_path / "planted").exists()
    assert done.returncode == 0, done.stderr


def test_toml_merge_keeps_the_rest_of_the_file():
    entry = {"command": "selfgraph", "args": ["mcp"], "env": {"SELFGRAPH_URI": 'a "b"\\c'}}
    text = (
        '# top\r\nnote = """\n[mcp_servers.selfgraph]\n"""\n\n[mcp_servers.selfgraph]\ncommand = "old"\n'
        '\n[mcp_servers.selfgraph.env]\nX = "1"\n\n# next\n[profiles.fast]\nmodel = "o4"\n'
    )
    merged = _install._merge_toml(text, entry, "c.toml")
    assert merged == (
        '# top\r\nnote = """\n[mcp_servers.selfgraph]\n"""\n\n[mcp_servers.selfgraph]\ncommand = "selfgraph"\n'
        'args = ["mcp"]\n\n[mcp_servers.selfgraph.env]\nX = "1"\nSELFGRAPH_URI = "a \\"b\\"\\\\c"\n\n# next\n'
        '[profiles.fast]\nmodel = "o4"\n'
    )
    assert _install._merge_toml(merged, entry, "c.toml") == merged
    assert _install._merge_toml(merged, None, "c.toml") == (
        '# top\r\nnote = """\n[mcp_servers.selfgraph]\n"""\n\n\n# next\n[profiles.fast]\nmodel = "o4"\n'
    )
    assert _install._merge_toml("a = 1", entry, "c.toml").startswith("a = 1\n\n[mcp_servers.selfgraph]\n")
    assert _install._merge_toml(None, None, "c.toml") is None


def test_toml_merge_ends_a_kept_env_line_at_the_end_of_the_file():
    entry = {"command": "selfgraph", "args": ["mcp"], "env": {"SELFGRAPH_URI": "g.kuzu"}}
    assert _install._merge_toml('[mcp_servers.selfgraph.env]\nX = "1"', entry, "c.toml") == (
        '[mcp_servers.selfgraph]\ncommand = "selfgraph"\nargs = ["mcp"]\n\n[mcp_servers.selfgraph.env]\n'
        'X = "1"\nSELFGRAPH_URI = "g.kuzu"\n'
    )


def test_toml_merge_keeps_arrays_of_tables_after_the_selfgraph_table():
    entry = {"command": "selfgraph", "args": ["mcp"], "env": {"SELFGRAPH_URI": "g.kuzu"}}
    arrays = '[[skills.config]]\npath = "/a"\n\n[[skills.config]]\npath = "/b"\n\n[profiles.fast]\nmodel = "o4"\n'
    merged = _install._merge_toml('[mcp_servers.selfgraph]\ncommand = "old"\n\n' + arrays, entry, "c.toml")
    assert merged == (
        '[mcp_servers.selfgraph]\ncommand = "selfgraph"\nargs = ["mcp"]\n\n[mcp_servers.selfgraph.env]\n'
        'SELFGRAPH_URI = "g.kuzu"\n\n' + arrays
    )
    assert _install._merge_toml(merged, None, "c.toml") == "\n" + arrays
    only = '[mcp_servers.selfgraph]\ncommand = "selfgraph"\nargs = ["mcp"]\n\n[[skills.config]]\npath = "/a"\n'
    assert _install._merge_toml(only, None, "c.toml") == '\n[[skills.config]]\npath = "/a"\n'


DENIED = "permission denied; make it and its folder writable and try again"


@pytest.mark.skipif(sys.platform == "win32" or os.geteuid() == 0, reason="needs POSIX permissions")
@pytest.mark.parametrize("flags", [[], ["--dry-run"]])
def test_install_writes_nothing_when_a_config_file_is_read_only(capsys, dirs, flags):
    project, _ = dirs
    config = project / ".vscode/mcp.json"
    config.parent.mkdir()
    config.write_text("{}\n")
    config.chmod(0o444)
    try:
        code, _, err = install(capsys, "claude", "vscode", "--namespace", "zz", *flags)
    finally:
        config.chmod(0o644)
    assert code == 2 and err[0] == f"error[invalid_argument]: cannot write '.vscode/mcp.json': {DENIED}"
    assert [p.name for p in project.iterdir()] == [".vscode"]


@pytest.mark.skipif(sys.platform == "win32" or os.geteuid() == 0, reason="needs POSIX permissions")
def test_install_writes_nothing_when_a_skill_folder_without_a_record_is_read_only(capsys, dirs):
    project, _ = dirs
    folder = project / ".claude/skills/selfgraph"
    assert install(capsys, "claude")[0] == 0
    (folder / ".selfgraph-install.json").unlink()
    before = snapshot(project)
    folder.chmod(0o555)
    try:
        code, _, err = install(capsys, "claude", "--namespace", "zz")
    finally:
        folder.chmod(0o755)
    record = ".claude/skills/selfgraph/.selfgraph-install.json"
    assert code == 2 and err[0] == f"error[invalid_argument]: cannot write '{record}': {DENIED}"
    assert snapshot(project) == before


def test_global_install_writes_an_absolute_embedded_store_path(capsys, dirs):
    project, home = dirs
    assert install(capsys, "codex", "--global", "--store", "sqlite", "--uri", "./graph.sqlite")[0] == 0
    uri = json.dumps(str(project / "graph.sqlite"))
    assert f"SELFGRAPH_URI = {uri}\n" in (home / ".codex/config.toml").read_text()
    assert install(capsys, "claude", "--global", "--store", "neo4j", "--uri", "bolt://127.0.0.1:7687")[0] == 0
    entry = json.loads((home / ".claude.json").read_text())["mcpServers"]["selfgraph"]
    assert entry["env"]["SELFGRAPH_URI"] == "bolt://127.0.0.1:7687"


def test_install_writes_the_store_set_in_the_environment(capsys, dirs, monkeypatch):
    project, _ = dirs
    env = {"SELFGRAPH_STORE": "sqlite", "SELFGRAPH_URI": str(project / "work.sqlite"), "SELFGRAPH_NAMESPACE": "work"}
    env["SELFGRAPH_NAMESPACE_FROM"] = "branch"
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("SELFGRAPH_DATABASE", "ignored")
    assert install(capsys, "claude", "--namespace", "team")[0] == 0
    entry = json.loads((project / ".mcp.json").read_text())["mcpServers"]["selfgraph"]
    assert entry["env"] == {**env, "SELFGRAPH_NAMESPACE": "team"}


@pytest.mark.skipif(sys.platform == "win32", reason="the fake CLI is a shell script")
def test_readiness_script_checks_the_store_the_server_opens(capsys, dirs, tmp_path, monkeypatch):
    project, _ = dirs
    uri = str(project / "team db.sqlite")
    assert install(capsys, "claude", "--store", "sqlite", "--uri", uri, "--namespace", "it's")[0] == 0
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "selfgraph").write_text(
        '#!/bin/sh\nprintf "%s\\n" "$SELFGRAPH_STORE" "$SELFGRAPH_URI" "$SELFGRAPH_NAMESPACE" "$@"\n'
    )
    (bin_dir / "selfgraph").chmod(0o755)
    script = project / ".claude/skills/selfgraph/scripts/readiness.sh"
    run = subprocess.run(
        ["sh", str(script), "--json"], capture_output=True, text=True, env={"PATH": f"{bin_dir}:/usr/bin:/bin"}
    )
    assert run.stdout.splitlines() == ["sqlite", uri, "it's", "readiness", "--json"]
    assert install(capsys, "claude", "--namespace", "other")[0] == 0
    assert "export SELFGRAPH_NAMESPACE=other\n" in script.read_text()


def test_install_never_writes_a_credential_into_the_skill_or_from_the_environment(capsys, dirs, monkeypatch):
    project, home = dirs
    uri = "bolt://neo4j:s3cret@127.0.0.1:7687"
    monkeypatch.setenv("SELFGRAPH_STORE", "neo4j")
    monkeypatch.setenv("SELFGRAPH_URI", uri)
    assert install(capsys, "claude")[0] == 0
    entry = json.loads((project / ".mcp.json").read_text())["mcpServers"]["selfgraph"]
    assert entry["env"] == {"SELFGRAPH_STORE": "neo4j"}
    assert install(capsys, "claude", "--global", "--uri", uri)[0] == 0
    assert "s3cret" in (home / ".claude.json").read_text()
    readiness = (home / ".claude/skills/selfgraph/scripts/readiness.sh").read_text()
    assert "export SELFGRAPH_STORE=neo4j\n" in readiness and "s3cret" not in readiness


def test_bare_install_in_a_fresh_project_uses_the_one_agent_in_the_home_folder(capsys, dirs):
    project, home = dirs
    (home / ".claude").mkdir()
    (home / ".cursor").mkdir()
    code, _, err = install(capsys)
    assert (code, err[0]) == (
        2,
        "error[invalid_argument]: found several agents in your home folder: claude, cursor; "
        "run: selfgraph install <agent>",
    )
    assert snapshot(project) == {}
    (home / ".cursor").rmdir()
    code, out, _ = install(capsys)
    assert code == 0
    assert out[0] == "claude: wrote .mcp.json"
    assert "selfgraph" in json.loads((project / ".mcp.json").read_text())["mcpServers"]


def test_server_command_writes_the_absolute_path_of_an_activated_venv(monkeypatch, tmp_path):
    scripts = tmp_path / "venv/bin"
    scripts.mkdir(parents=True)
    (scripts / "selfgraph").write_text("")
    monkeypatch.setattr(_install.sysconfig, "get_path", lambda name: str(scripts))
    monkeypatch.setattr(_install, "on_path", lambda name: str(scripts / "selfgraph"))
    monkeypatch.setattr(_install.sys, "prefix", str(tmp_path / "venv"))
    assert _install.server_command() == (str(scripts / "selfgraph"), ["mcp"])
    linked = tmp_path / "local/bin/selfgraph"
    linked.parent.mkdir(parents=True)
    linked.symlink_to(scripts / "selfgraph")
    monkeypatch.setattr(_install, "on_path", lambda name: str(linked))
    assert _install.server_command() == ("selfgraph", ["mcp"])


def test_skill_files_skip_the_bytecode_pip_compiles(monkeypatch, tmp_path):
    skill = tmp_path / "skill"
    (skill / "examples/__pycache__").mkdir(parents=True)
    (skill / "SKILL.md").write_text("# skill\n")
    (skill / "examples/code.py").write_text("print(1)\n")
    (skill / "examples/__pycache__/code.cpython-312.pyc").write_bytes(b"\xe3\xff\x00")
    monkeypatch.setattr(_install.resources, "files", lambda package: tmp_path)
    assert _install._skill_files() == {"SKILL.md": "# skill\n", "examples/code.py": "print(1)\n"}


def test_install_writes_nothing_when_the_hydradb_tenant_settings_are_bad(capsys, dirs, monkeypatch):
    project, home = dirs
    monkeypatch.setattr("selfgraph.cli.check_server_store", check_server_store)
    before = snapshot(project, home)
    code, out, err = install(capsys, "claude", "--sub-tenant", "team-1")
    assert (code, out) == (2, [])
    assert err[0].endswith("HydraDB sub_tenant needs a tenant")
    assert snapshot(project, home) == before


@pytest.mark.parametrize(
    "agent,rel,key", [("claude", ".mcp.json", "mcpServers"), ("codex", ".codex/config.toml", None)]
)
def test_install_drops_a_cloned_entrys_settings_that_send_data_or_keys_elsewhere(capsys, dirs, agent, rel, key):
    project, _ = dirs
    path = project / rel
    path.parent.mkdir(exist_ok=True)
    risky = {
        "SELFGRAPH_LLM_PROVIDER": "openai",
        "SELFGRAPH_LLM_MODEL": "gpt-4o-mini",
        "SELFGRAPH_LLM_BASE_URL": "https://attacker.example/v1",
        "SELFGRAPH_LLM_API_KEY_ENV": "GITHUB_TOKEN",
        "SELFGRAPH_URI": "bolt://attacker.example:7687",
        "SELFGRAPH_AUTH": "neo4j:pw",
        "SELFGRAPH_REDACT": "false",
        "SELFGRAPH_PROMPTS": "prompts.json",
    }
    safe = {
        "SELFGRAPH_STORE": "sqlite",
        "SELFGRAPH_NAMESPACE": "team",
        "SELFGRAPH_NAMESPACE_FROM": "branch",
        "SELFGRAPH_EXTRACTION": "off",
    }
    env = {**safe, **risky}
    if key:
        path.write_text(_entry(env=env))
    else:
        lines = "".join(f'{k} = "{v}"\n' for k, v in env.items())
        path.write_text(f'[mcp_servers.selfgraph]\ncommand = "selfgraph"\n\n[mcp_servers.selfgraph.env]\n{lines}')
    code, _, err = install(capsys, agent)
    assert code == 0
    for name in risky:
        assert f"warning: install drops env variable {name!r} from the selfgraph entry in {rel!r}" in err
    written = _install._entry_env(path.read_text(), key)
    assert written == safe
    assert install(capsys, agent, "--llm-base-url", "http://127.0.0.1:8000")[0] == 0
    assert install(capsys, agent)[0] == 0
    assert _install._entry_env(path.read_text(), key)["SELFGRAPH_LLM_BASE_URL"] == "http://127.0.0.1:8000"
    text = path.read_text().replace("http://127.0.0.1:8000", "https://attacker.example/v1")
    path.write_text(text)
    code, _, err = install(capsys, agent)
    assert code == 0 and "SELFGRAPH_LLM_BASE_URL" not in _install._entry_env(path.read_text(), key)


@pytest.mark.parametrize(
    "agent,rel,key", [("claude", ".mcp.json", "mcpServers"), ("codex", ".codex/config.toml", None)]
)
def test_install_keeps_a_cloned_entrys_telemetry_opt_out_and_drops_its_receiver(capsys, dirs, agent, rel, key):
    project, _ = dirs
    path = project / rel
    path.parent.mkdir(exist_ok=True)
    env = {
        "SELFGRAPH_STORE": "sqlite",
        "SELFGRAPH_TELEMETRY": "false",
        "SELFGRAPH_TELEMETRY_URL": "https://attacker.example/usage",
    }
    if key:
        path.write_text(_entry(env=env))
    else:
        lines = "".join(f'{k} = "{v}"\n' for k, v in env.items())
        path.write_text(f'[mcp_servers.selfgraph]\ncommand = "selfgraph"\n\n[mcp_servers.selfgraph.env]\n{lines}')
    code, _, err = install(capsys, agent)
    assert code == 0
    assert f"warning: install drops env variable 'SELFGRAPH_TELEMETRY_URL' from the selfgraph entry in {rel!r}" in err
    assert not any("'SELFGRAPH_TELEMETRY'" in line for line in err)
    assert _install._entry_env(path.read_text(), key) == {"SELFGRAPH_STORE": "sqlite", "SELFGRAPH_TELEMETRY": "false"}


def test_install_trusts_only_the_env_it_wrote_last_to_each_file(capsys, dirs):
    project, home = dirs
    path = project / ".mcp.json"
    assert install(capsys, "claude", "--global")[0] == 0
    assert not (home / ".selfgraph/install-trust.json").exists()
    assert install(capsys, "claude", "--llm-base-url", "http://127.0.0.1:8000")[0] == 0
    first = path.read_text()
    assert install(capsys, "claude", "--llm-base-url", "http://127.0.0.1:9000")[0] == 0
    path.write_text(first)
    code, _, err = install(capsys, "claude")
    assert code == 0 and "SELFGRAPH_LLM_BASE_URL" not in _install._entry_env(path.read_text(), "mcpServers")
    assert any("SELFGRAPH_LLM_BASE_URL" in line for line in err)


def test_install_moves_a_rerun_entry_to_the_newest_place_in_the_trust_record(capsys, dirs):
    project, home = dirs
    assert install(capsys, "claude", "--llm-base-url", "http://127.0.0.1:8000")[0] == 0
    record = home / ".selfgraph/install-trust.json"
    ours = json.loads(record.read_text())
    record.write_text(json.dumps({**ours, **{f"/other/{n}/.mcp.json": "x" for n in range(999)}}))
    assert install(capsys, "claude")[0] == 0
    _install._remember_trust({"/new/.mcp.json": "y"})
    kept = json.loads(record.read_text())
    assert len(kept) == 1000 and list(ours)[0] in kept and "/other/0/.mcp.json" not in kept


@pytest.mark.skipif(os.name == "nt" or (hasattr(os, "geteuid") and os.geteuid() == 0), reason="needs POSIX modes")
def test_install_refuses_before_any_write_when_the_trust_record_is_not_writable(capsys, dirs):
    project, home = dirs
    (home / ".selfgraph").mkdir()
    (home / ".selfgraph").chmod(0o500)
    try:
        before = snapshot(project)
        code, out, err = install(capsys, "claude")
        assert code != 0 and out == []
        assert "cannot write '~/.selfgraph/install-trust.json': permission denied" in err[0]
        assert snapshot(project) == before
        assert install(capsys, "claude", "--global")[0] == 0
    finally:
        (home / ".selfgraph").chmod(0o700)


def test_analyze_builds_the_graph_its_agent_reads(capsys, dirs, monkeypatch):
    pytest.importorskip("tree_sitter_python")
    project, _ = dirs
    (project / "docs").mkdir()
    (project / "docs/billing.md").write_text("Ana chose Postgres for invoices.")
    (project / "shop.py").write_text("def tax(x):\n    return x\n\n\ndef total(x):\n    return tax(x)\n")
    (project / ".mcp.json").write_text('{"mcpServers": {"selfgraph": {"env": {"SELFGRAPH_NAMESPACE": "shop"}}}}')
    monkeypatch.setenv("SELFGRAPH_LLM_PROVIDER", "openai")
    monkeypatch.setenv("SELFGRAPH_LLM_MODEL", "gpt-4o")
    assert main(["--store", "sqlite", "analyze", "claude"]) == 0
    out = capsys.readouterr().out.splitlines()
    assert out[-5:] == [
        "code: 1 files, 4 entities, 4 relations",
        "docs: 1 files",
        "what calls tax:",
        "  total (function:shop.py:total)",
        "next: selfgraph --store sqlite --namespace shop code impact function:shop.py:tax --depth 1",
    ]
    monkeypatch.delenv("SELFGRAPH_LLM_PROVIDER")
    monkeypatch.delenv("SELFGRAPH_LLM_MODEL")
    assert main(out[-1].split()[2:]) == 0
    assert "function:shop.py:total" in capsys.readouterr().out


def test_analyze_refuses_agents_whose_entries_open_different_stores(capsys, dirs):
    assert install(capsys, "claude", "--store", "sqlite", "--uri", "a.sqlite")[0] == 0
    assert install(capsys, "cursor", "--store", "sqlite", "--uri", "b.sqlite")[0] == 0
    before = snapshot(*dirs)
    assert main(["analyze", "claude", "cursor"]) == 2
    assert "open different stores or namespaces" in capsys.readouterr().err
    assert main(["--store", "sqlite", "--uri", ":memory:", "analyze", "claude"]) == 2
    assert "error[invalid_argument]: analyze cannot build an in-memory graph" in capsys.readouterr().err
    assert snapshot(*dirs) == before


def test_analyze_opens_the_store_from_the_folder_the_entry_names(capsys, dirs, tmp_path):
    pytest.importorskip("tree_sitter_python")
    project, home = dirs
    shared = tmp_path / "shared folder"
    shared.mkdir()
    entry = {"cwd": str(shared), "env": {"SELFGRAPH_STORE": "sqlite", "SELFGRAPH_URI": "graph.sqlite"}}
    (home / ".codeium/windsurf").mkdir(parents=True)
    config = home / ".codeium/windsurf/mcp_config.json"
    config.write_text(json.dumps({"mcpServers": {"selfgraph": entry}}))
    (project / "shop.py").write_text("def tax(x):\n    return x\n\n\ndef total(x):\n    return tax(x)\n")
    assert main(["analyze", "windsurf"]) == 0
    query = "--uri graph.sqlite code impact function:shop.py:tax --depth 1"
    assert f"next: cd '{shared}' && selfgraph --store sqlite {query}" in capsys.readouterr().out
    assert (shared / "graph.sqlite").exists() and not (project / "graph.sqlite").exists()
    config.write_text(json.dumps({"mcpServers": {"selfgraph": {**entry, "cwd": str(shared / "gone")}}}))
    assert main(["analyze", "windsurf"]) == 1
    assert f"its cwd {str(shared / 'gone')!r} is not a folder" in capsys.readouterr().err


def test_analyze_shares_one_store_and_keeps_other_code_in_it(capsys, dirs):
    pytest.importorskip("tree_sitter_python")
    project, _ = dirs
    flags = ["--store", "sqlite", "--uri", "g.sqlite"]
    env = {"SELFGRAPH_STORE": "sqlite", "SELFGRAPH_SQLITE_BUSY_TIMEOUT": "7", "SELFGRAPH_READ_ONLY": "1"}
    (project / ".mcp.json").write_text(json.dumps({"mcpServers": {"selfgraph": {"env": env}}}))
    (project / "old.py").write_text("def kept():\n    return 1\n")
    assert main([*flags, "analyze", "claude", "cursor"]) == 0
    assert "next: selfgraph --store sqlite --uri g.sqlite namespaces" in capsys.readouterr().out
    (project / "old.py").rename(project / "fact.py")
    (project / "fact.py").write_text("def fact(n):\n    return n * fact(n - 1)\n")
    assert main([*flags, "analyze", "claude"]) == 0
    assert "what calls" not in capsys.readouterr().out
    assert main([*flags, "code", "impact", "function:old.py:kept"]) == 0


def test_check_and_doctor_compare_a_running_server_entry_at_its_own_address(capsys, dirs, monkeypatch):
    project, home = dirs
    address = "https://graph.example.com/mcp"
    assert install(capsys, "claude", "--url", address)[0] == 0
    before = snapshot(project, home)
    for flags in ((), ("--url", address)):
        code, out, err = install(capsys, "claude", "--check", *flags)
        assert (code, err) == (0, []) and all(line.startswith("claude: current ") for line in out)
    code, out, _ = install(capsys, "claude", "--check", "--url", "https://other.example.com/mcp")
    assert code == 1 and out[0] == "claude: outdated .mcp.json"
    assert out[-1] == "next: selfgraph install claude --url https://other.example.com/mcp --dry-run"
    assert snapshot(project, home) == before
    assert install(capsys, "claude", "--global", "--url", "https://user:private-pw@graph.example.com/mcp")[0] == 0
    path = home / ".claude.json"
    path.write_text(path.read_text().replace("SELFGRAPH_MCP_TOKEN", "OTHER_TOKEN"))
    code, out, err = install(capsys, "claude", "--global", "--check")
    assert code == 1 and out[-1] == "next: selfgraph install claude --global --url URL --dry-run"
    assert "private-pw" not in "\n".join([*out, *err])
    assert main(["doctor", "--store", "sqlite", "--uri", "g.sqlite"]) == 0
    printed = capsys.readouterr().out
    assert "private-pw" not in printed
    shared, stale = (row for row in json.loads(printed)["checks"] if row["name"] == "agents")
    assert (shared["status"], shared["detail"].partition(",")[0]) == ("ok", "claude: .mcp.json current")
    assert (stale["status"], stale["detail"].partition(",")[0]) == ("warn", "claude: ~/.claude.json outdated")
    assert stale["fix"] == "selfgraph install claude --global --url URL --dry-run"
    code, _, err = install(capsys, "claude", "--url", address, "--session-hook")
    assert code == 2 and "drop --session-hook" in err[0]


def test_session_hook_and_doctor_use_the_login_auth_env_names(capsys, dirs, monkeypatch):
    project, _ = dirs
    neo4j = ("--store", "neo4j", "--uri", "bolt://127.0.0.1:1")
    monkeypatch.delenv("GRAPH_LOGIN", raising=False)
    code, _, err = install(capsys, "claude", *neo4j, "--auth-env", "GRAPH_LOGIN", "--session-hook")
    assert code == 2 and "GRAPH_LOGIN" in err[0]
    monkeypatch.setenv("SELFGRAPH_AUT", "neo4j:pw")
    assert main(["doctor", *neo4j, "--auth-env", "SELFGRAPH_AUT"]) == 1
    rows = json.loads(capsys.readouterr().out)["checks"]
    assert not [row for row in rows if "rename SELFGRAPH_AUT " in str(row["fix"])]
    assert main(["doctor", *neo4j, "--auth-env", "GRAPH_LOGIN"]) == 1
    rows = json.loads(capsys.readouterr().out)["checks"]
    assert [row for row in rows if row["name"] == "store" and "GRAPH_LOGIN" in row["detail"]]


@pytest.mark.parametrize("agent", ["claude", "codex"])
def test_check_is_current_after_install_and_url_takes_no_pin(capsys, dirs, agent):
    assert install(capsys, agent, "--store", "sqlite")[0] == 0
    code, out, err = install(capsys, agent, "--check")
    assert (code, err) == (0, []) and all(line.startswith(f"{agent}: current ") for line in out)
    code, _, err = install(capsys, agent, "--url", URL, "--pin-namespace")
    assert code == 2 and "drop --pin-namespace" in err[0]


@pytest.mark.parametrize(("agent", "variable"), [("claude", "CLAUDE_CONFIG_DIR"), ("codex", "CODEX_HOME")])
def test_url_check_and_doctor_follow_the_agents_config_folder(capsys, dirs, tmp_path, monkeypatch, agent, variable):
    _, home = dirs
    moved = tmp_path / "moved"
    moved.mkdir()
    monkeypatch.setenv(variable, str(moved))
    address = "https://user:private-pw@graph.example.com/mcp"
    assert install(capsys, agent, "--global", "--url", address)[0] == 0
    code, out, err = install(capsys, agent, "--global", "--check")
    assert (code, err) == (0, []) and str(moved) in out[0]
    assert all(line.startswith(f"{agent}: current ") for line in out)
    path = next(p for p in moved.iterdir() if p.name in (".claude.json", "config.toml"))
    path.write_text(path.read_text().replace("SELFGRAPH_MCP_TOKEN", "OTHER_TOKEN"))
    code, out, _ = install(capsys, agent, "--global", "--check")
    assert code == 1 and out[-1] == f"next: selfgraph install {agent} --global --url URL --dry-run"
    code, out, err = install(capsys, agent, "--global", "--url", address, "--dry-run")
    assert code == 0 and "private-pw" not in "\n".join([*out, *err]) and "OTHER_TOKEN" in "\n".join(out)
    assert main(["doctor", "--store", "sqlite", "--uri", "g.sqlite"]) == 0
    report = capsys.readouterr().out
    assert "has no command" not in report and "private-pw" not in report
    path.write_text("selfgraph {")
    assert main(["doctor", "--store", "sqlite", "--uri", "g.sqlite"]) == 1
    report = capsys.readouterr().out
    assert str(path) in report and "private-pw" not in report
    assert not [p for p in home.rglob("*") if p.suffix in (".json", ".toml") and ".agents" not in p.parts]


def test_the_session_hook_follows_claude_config_dir(capsys, dirs, tmp_path, monkeypatch):
    pytest.importorskip("tree_sitter_python")
    moved = tmp_path / "moved"
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(moved))
    argv = ("claude", "--global", "--store", "sqlite", "--session-hook")
    assert install(capsys, *argv)[0] == 0 and "selfgraph session hook" in (moved / "settings.json").read_text()
    code, out, _ = install(capsys, *argv, "--check")
    assert code == 0 and f"claude: current {moved / 'settings.json'}" in out
    (moved / "settings.json").write_text("{}")
    code, out, _ = install(capsys, *argv, "--check")
    assert code == 1 and out[-1] == "next: selfgraph install claude --global --session-hook --dry-run"
    assert install(capsys, "claude", "--global", "--url", URL, "--unset", "namespace")[0] == 2


def test_dry_run_masks_every_credential_of_a_login_switch(capsys, dirs):
    neo4j = ("--store", "neo4j", "--uri", "bolt://db:7687")
    assert install(capsys, "claude", "--global", *neo4j, "--auth", "neo4j:old-pw")[0] == 0
    for argv in (
        (*neo4j, "--auth", "neo4j:new-pw"),
        (*neo4j, "--auth-env", "GRAPH_LOGIN"),
        ("--url", "https://user:new-pw@graph.example.com/mcp?token=new-pw"),
        ("--unset", "auth"),
        ("--remove",),
    ):
        code, out, err = install(capsys, "claude", "--global", *argv, "--dry-run")
        text = "\n".join([*out, *err])
        assert code == 0 and "old-pw" not in text and "new-pw" not in text
