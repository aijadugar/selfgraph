from __future__ import annotations

import argparse
import inspect

import pytest

from selfgraph import SelfGraph
from selfgraph.cli import build_parser, main
from selfgraph.client import _ConnectionOptions, _GraphOptions
from selfgraph.runtime import SETTING_KEYS

MCP_ONLY = {"read_only", "pin_namespace", "allow_remote_code", "tools"}
HYDRADB_ONLY = {"tenant", "sub_tenant"}
NOT_SETTINGS = {
    "llm",
    "extractor",
    "seeds",
    "embedder",
    "rerank",
    "reranker",
    "provider",
    "cypher_timeout",
    "cypher_max_rows",
    "options",
}


class Captured(Exception):
    pass


@pytest.fixture
def captured(monkeypatch):
    """Record the settings the CLI hands to the graph or the MCP server, without connecting.

    @param monkeypatch (pytest.MonkeyPatch): restores the patches and the environment.
    @return (list): the settings of each run, appended as the CLI reaches them.
    """
    seen = []

    def record(settings, *args, **kwargs):
        seen.append(settings)
        raise Captured

    for key in SETTING_KEYS:
        monkeypatch.delenv(f"SELFGRAPH_{key.upper()}", raising=False)
    monkeypatch.setattr("selfgraph.cli.check_settings", lambda settings: settings)
    monkeypatch.setattr("selfgraph.cli.build_graph", record)
    monkeypatch.setattr("selfgraph.mcp.server.run_stdio", record)
    return seen


def _flag(key):
    """Find the CLI option that sets one setting, on the global flags or on mcp.

    @param key (str): the GraphSettings field.
    @return (argparse.Action): the option.
    """
    parser = build_parser()
    mcp = next(a for a in parser._actions if isinstance(a, argparse._SubParsersAction)).choices["mcp"]
    actions = {a.dest: a for a in (mcp if key in MCP_ONLY else parser)._actions}
    assert key in actions, f"GraphSettings.{key} has no CLI flag; add --{key.replace('_', '-')}"
    action = actions[key]
    assert f"--{key.replace('_', '-')}" in action.option_strings
    return action


def _run(captured, argv):
    with pytest.raises(Captured):
        main(argv)
    return captured.pop()


@pytest.mark.parametrize("key", [key for key in SETTING_KEYS if key not in HYDRADB_ONLY])
def test_every_graph_setting_is_a_cli_flag_and_a_selfgraph_env_var_for_commands_and_mcp(captured, monkeypatch, key):
    action = _flag(key)
    flag = f"--{key.replace('_', '-')}"
    value = action.choices[0] if action.choices else "1"
    given = [flag] if action.nargs == 0 else [flag, value]
    store = [] if key == "store" else ["--store", "neo4j"]
    commands = [["mcp"]] if key in MCP_ONLY else [["init"], ["mcp"]]
    for command in commands:
        settings = _run(captured, [*store, *command, *given])
        assert getattr(settings, key) == (True if action.nargs == 0 else value), (command, flag)
        monkeypatch.setenv(f"SELFGRAPH_{key.upper()}", value)
        assert getattr(_run(captured, [*store, *command]), key) == value, (command, f"SELFGRAPH_{key.upper()}")
        monkeypatch.delenv(f"SELFGRAPH_{key.upper()}")


@pytest.mark.parametrize("key", sorted(HYDRADB_ONLY))
def test_hydradb_tenant_settings_are_cli_flags_and_selfgraph_env_vars_for_commands_and_mcp(captured, monkeypatch, key):
    flag = f"--{key.replace('_', '-')}"
    scope = [] if key == "tenant" else ["--tenant", "acme"]
    for command in (["init"], ["mcp"]):
        settings = _run(captured, ["--store", "hydradb", *scope, *command, flag, "team-1"])
        assert getattr(settings, key) == "team-1", (command, flag)
        monkeypatch.setenv(f"SELFGRAPH_{key.upper()}", "team-1")
        assert getattr(_run(captured, ["--store", "hydradb", *scope, *command]), key) == "team-1", command
        monkeypatch.delenv(f"SELFGRAPH_{key.upper()}")


def test_sync_and_async_connect_type_every_graph_setting():
    assert sorted(_ConnectionOptions.__annotations__) == sorted(SETTING_KEYS)


def test_every_selfgraph_option_is_a_graph_setting_or_listed_as_not_one():
    options = set(inspect.signature(SelfGraph.__init__).parameters) - {"self"}
    assert options - set(SETTING_KEYS) == NOT_SETTINGS
    assert set(_GraphOptions.__annotations__) == options - {"store", "options"}
