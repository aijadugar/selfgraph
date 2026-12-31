import argparse
import errno
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import sys
from datetime import datetime, timezone

import pytest
from helpers import (
    AB_FACTS,
    RAW_CYPHER,
    cli,
    cli_error,
    extracting_llm,
    fresh_graph,
    json_file,
    kuzu_main,
    new_graph,
    preference_update_recorder,
    run,
    skip_on_generic,
    t_entities,
    utc,
)

import selfgraph
import selfgraph.cli as cli_module
from selfgraph._human import summary
from selfgraph._serde import from_iso
from selfgraph.cli import _USAGE_CODES, _metadata, build_parser, dispatch, main
from selfgraph.errors import WARNING_HINTS, SelfGraphError, ValidationError, install_command
from selfgraph.runtime import parse_time, read_json


def test_namespaces_prints_the_store_namespaces_and_the_active_one(capsys):
    g = fresh_graph("cli-ns")
    run(g.insert.facts(AB_FACTS))
    out = cli(g, ["namespaces"], capsys)
    assert out["active"] == g.namespace
    counts = {"relation_history": 0, "preferences": 0, "preference_history": 0, "decisions": 0, "sources": 0}
    assert {"namespace": g.namespace, "entities": 2, "relations": 1, **counts, "passages": 0} in out["namespaces"]


def test_context_only_lists_passage_sources_on_stderr(capsys, tmp_path):
    store = ["--store", "sqlite", "--uri", str(tmp_path / "notes.sqlite")]
    files = {
        "billing.md": "The billing service moved to Postgres in May.",
        "infra.md": "The billing service runs on Kubernetes in June.",
    }
    notes = tmp_path / "notes"
    notes.mkdir()
    for name, text in files.items():
        (notes / name).write_text(text, encoding="utf-8")
    assert main([*store, "sync", str(notes)]) == 0
    capsys.readouterr()
    query = [*store, "retrieve", "billing service", "--context-only"]
    assert main(query) == 0
    out, err = capsys.readouterr()
    lines = out.splitlines()
    assert len(lines) == len(files)
    for name, text in files.items():
        number = lines.index(f"SOURCE | {text}") + 1
        assert f"  #{number} 'notes/{name}'\n" in err
    assert main(["--quiet", *query]) == 0
    assert capsys.readouterr() == (out, "")


def test_retrieve_note_names_the_namespace_and_the_store(capsys, tmp_path):
    path = str(tmp_path / "empty.sqlite")
    assert main(["--store", "sqlite", "--uri", path, "--namespace", "notes", "retrieve", "acme", "--context-only"]) == 0
    note = "note: retrieve found no context: empty_graph (namespace 'notes' in store sqlite at "
    assert f"{note}{path!r})\n" in capsys.readouterr().err


def test_commands_that_found_or_did_nothing_say_so_on_stderr_and_quiet_hides_it(capsys, tmp_path):
    g = fresh_graph("cli-notes")
    note, empty, code = tmp_path / "doc.md", tmp_path / "empty", tmp_path / "code"
    note.write_text("Ann works at Acme.")
    empty.mkdir()
    code.mkdir()
    (code / "m.py").write_text("def f():\n    pass\n")

    def notes(graph, *argv):
        assert run(dispatch(graph, build_parser().parse_args(argv))) == 0
        return capsys.readouterr().err

    assert notes(g, "code", "index", str(code)) == ""
    drop = ("drop-namespace", "--yes", "--confirm")
    unused = fresh_graph("cli-nope")
    for graph, argv, text in (
        (g, ("retrieve", "zebra", "--context-only"), "retrieve found no context: no_seeds_matched"),
        (g, ("code", "index", str(empty), "--keep-missing"), "code index found no file it can index"),
        (g, ("code", "impact", "file:m.py"), "'file:m.py' is a file, and impact found no calls to follow from it"),
        (g, ("insert", "text", str(note)), f"{str(note)!r} is a file, and only its name is stored as the text"),
        (unused, (*drop, unused.namespace), f"namespace {unused.namespace!r} holds nothing"),
    ):
        assert notes(graph, *argv).startswith(f"note: {text}"), argv
        assert notes(graph, "-q", *argv) == ""
    for argv in (
        ("code", "impact", "function:m.py:f"),
        ("code", "impact", "file:m.py", "--relation-type", "IMPORTS"),
        ("insert", "text", str(tmp_path)),
        (*drop, g.namespace),
    ):
        assert "note: " not in notes(g, *argv)


def test_insert_facts_then_read(capsys, tmp_path):
    g = new_graph()
    path = json_file(
        tmp_path, "facts.json", {"entities": [{"name": "HydraDB", "type": "Company", "id": "company:hydradb"}]}
    )
    assert cli(g, ["insert", "facts", path], capsys)["entities"][0]["id"] == "company:hydradb"
    assert cli(g, ["entity", "get", "company:hydradb"], capsys)["name"] == "HydraDB"
    assert [e["id"] for e in cli(g, ["entity", "list", "--type", "Company"], capsys)["items"]] == ["company:hydradb"]

    if RAW_CYPHER:
        query = "MATCH (e:Entity {id:'company:hydradb', ns:'default'}) RETURN e.id AS id"
        assert {"id": "company:hydradb"} in cli(g, ["query", query], capsys)["rows"]


def test_insert_facts_reads_jsonl_in_batches(capsys, tmp_path):
    g = new_graph()
    rows = [
        {"entities": [{"type": "Person", "name": "Ann"}]},
        {"entities": [{"type": "Person", "name": "Bob"}]},
        {"relations": [{"from_entity": "person:ann", "type": "KNOWS", "to_entity": "person:bob"}]},
    ]
    path = tmp_path / "facts.jsonl"
    path.write_text("\n".join(json.dumps(r) for r in rows[:2]) + "\n\n" + json.dumps(rows[2]) + "\n", encoding="utf-8")
    out = cli(g, ["insert", "facts", str(path), "--jsonl", "--batch-size", "2", "--source-id", "crm"], capsys)
    assert out["status"] == "created"
    assert [e["id"] for e in out["entities"]] == ["person:ann", "person:bob"]
    assert len(out["relations"]) == 1 and out["outcomes"]["entities"]["created"] == 2
    assert "entities: 2 created\nrelations: 1 created" in str(summary(out))
    path.write_text(
        json.dumps({"relations": [{**rows[2]["relations"][0], "to_entity": "person:zed"}]}), encoding="utf-8"
    )
    with pytest.raises(ValidationError, match="unknown references"):
        cli(g, ["insert", "facts", str(path), "--jsonl"], capsys)
    assert f"no line of {str(path)!r} was written" in capsys.readouterr().err
    names = [json.dumps({"entities": [{"type": "Person", "name": n}]}) for n in ("Cy\u2028D", "Dee", "Eve")]
    for bad in (b"{nope", b'{"entities": 1}', b'{"entities": [{"type": 1}]}', b'"\xff"'):
        path.write_bytes("\n".join([*names, ""]).encode() + bad)
        with pytest.raises(ValidationError):
            cli(g, ["insert", "facts", str(path), "--jsonl", "--batch-size", "2"], capsys)
        assert f"lines 1-2 of {str(path)!r} were written, but none after them" in capsys.readouterr().err
    assert run(g.entities.get("person:dee")) and run(g.entities.get("person:eve")) is None
    with pytest.raises(ValidationError, match="--replace-source cannot be used with --jsonl"):
        cli(g, ["insert", "facts", str(path), "--jsonl", "--replace-source", "--source-id", "s"], capsys)


def test_source_commands_list_get_retire_and_erase(capsys):
    g = fresh_graph("cli-sources")
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Ann"}]}, source_id="crm"))
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Bob"}]}, source_id="wiki"))
    assert [s["source_id"] for s in cli(g, ["source", "list"], capsys)["items"]] == ["crm", "wiki"]
    assert cli(g, ["source", "get", "crm"], capsys)["entities"] == 1
    with pytest.raises(SelfGraphError, match="Source 'nope' does not exist"):
        cli(g, ["source", "get", "nope"], capsys)
    with pytest.raises(ValidationError, match="source erase needs --yes"):
        cli(g, ["source", "erase", "crm"], capsys)
    plan = cli(g, ["source", "erase", "crm", "--dry-run"], capsys)
    assert (plan["dry_run"], plan["erased"], plan["deleted_entities"]) == (True, ["person:ann"], 0)
    assert cli(g, ["source", "retire", "wiki", "--at", "2024-01-01"], capsys)["source_id"] == "wiki"
    assert cli(g, ["source", "erase", "crm", "--yes"], capsys)["deleted_entities"] == 1
    assert [s["source_id"] for s in cli(g, ["source", "list"], capsys)["items"]] == ["wiki"]


def test_source_check_lists_the_quotes_that_drifted_from_a_file(capsys, tmp_path):
    g = fresh_graph("cli-source-check")
    people = [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}]
    works = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}
    facts = {"entities": people, "relations": [{**works, "evidence": [{"source_id": "memo", "quote": "at Acme"}]}]}
    run(g.insert.text("Ann works at Acme.", source_id="memo", facts=facts))
    memo = tmp_path / "memo.txt"
    memo.write_text("Now Ann works at Acme.", encoding="utf-8")
    out = cli(g, ["source", "check", "memo", str(memo)], capsys)
    assert (out["intact"], [d["status"] for d in out["drifted"]]) == (0, ["moved"])


def test_entity_create_parses_props_and_aliases(capsys):
    g = new_graph()
    argv = ["entity", "create", "--name", "A", "--type", "T", "--id", "t:a", "--alias", "Ay"]
    out = cli(g, [*argv, "--prop", "score=1", "--prop", "tag=x"], capsys)
    assert out["id"] == "t:a"
    assert out["aliases"] == ["Ay"]
    assert out["properties"] == {"score": 1, "tag": "x"}


def test_nan_and_infinity_are_text_in_flags_and_invalid_json_in_files(capsys, tmp_path):
    g = new_graph()
    argv = ["entity", "create", "--name", "A", "--type", "T", "--id", "t:a"]
    out = cli(g, [*argv, "--prop", "a=NaN", "--prop", "b=Infinity", "--prop", "c=-Infinity"], capsys)
    assert out["properties"] == {"a": "NaN", "b": "Infinity", "c": "-Infinity"}
    assert _metadata(["n=NaN"]) == {"n": "NaN"}
    with pytest.raises(ValidationError, match="^invalid JSON in --metadata: Infinity is not a JSON value$"):
        _metadata(['{"n": Infinity}'])
    path = tmp_path / "facts.json"
    path.write_text('{"entities": [{"type": "T", "name": "W", "properties": {"x": NaN}}]}', encoding="utf-8")
    with pytest.raises(ValidationError, match="^invalid JSON in '.*facts.json': NaN is not a JSON value$"):
        read_json(str(path))


def test_relation_create_update_versions(capsys):
    g = new_graph()
    t_entities(g, "a", "b")
    assert cli(g, ["relation", "create", "t:a", "KNOWS", "t:b", "--id", "relation:r1"], capsys)["id"] == "relation:r1"
    assert cli(g, ["relation", "update", "relation:r1", "--set", "weight=2"], capsys)["properties"]["weight"] == 2
    assert [v["revision"] for v in cli(g, ["relation", "versions", "relation:r1"], capsys)["items"]] == [2, 1]


@skip_on_generic
def test_query_param_is_json_typed(capsys):
    g = new_graph()
    cli(g, ["entity", "create", "--name", "A", "--type", "T", "--id", "t:a"], capsys)
    query = "MATCH (e:Entity {id:$id, ns:'default'}) RETURN e.id AS id"
    assert {"id": "t:a"} in cli(g, ["query", query, "--param", 'id="t:a"'], capsys)["rows"]


def test_insert_text_dash_reads_stdin(capsys, monkeypatch):
    g = new_graph()
    monkeypatch.setattr("sys.stdin", io.StringIO("Acme Corp hired Jane Doe."))
    out = cli(g, ["insert", "text", "-", "--event-time", "2024-01-02T03:04:05+00:00"], capsys)
    assert {e["name"] for e in out["entities"]} >= {"Acme Corp", "Jane Doe"}
    assert out["relations"] and all(r["event_time"] == "2024-01-02T03:04:05Z" for r in out["relations"])


def test_search_and_retrieve_dash_read_the_query_from_stdin(capsys, monkeypatch):
    g = new_graph()
    cli(g, ["entity", "create", "--name", "Ann Lee", "--type", "Person"], capsys)
    for command in ("search", "retrieve"):
        for typed in ("Ann Lee\n", "Ann Lee\r\n", "Ann Lee"):
            monkeypatch.setattr("sys.stdin", io.StringIO(typed))
            out = cli(g, [command, "-"], capsys)
            assert (out["query"], out["reason"]) == ("Ann Lee", None)


def test_query_dash_reads_the_statement_from_stdin(capsys, monkeypatch, tmp_path):
    monkeypatch.setattr("sys.stdin", io.StringIO("RETURN $v AS v\n"))
    assert kuzu_main(tmp_path, "query", "-", "--param", "v=1") == 0
    assert json.loads(capsys.readouterr().out)["rows"] == [{"v": 1}]


def test_insert_facts_dash_says_it_reads_stdin_only_on_a_terminal(capsys, monkeypatch):
    g = new_graph()
    note = "note: reading facts JSON from stdin; end it with Ctrl-D\n"
    for terminal, flags, expected in ((True, [], note), (True, ["-q"], ""), (False, [], "")):
        stdin = io.StringIO(json.dumps(AB_FACTS))
        monkeypatch.setattr(stdin, "isatty", lambda terminal=terminal: terminal)
        monkeypatch.setattr("sys.stdin", stdin)
        assert run(dispatch(g, build_parser().parse_args([*flags, "insert", "facts", "-"]))) == 0
        assert capsys.readouterr().err == expected


@pytest.mark.parametrize(
    ("argv", "name", "command"),
    [
        (["entity", "create", "--name", "Big", "--type", "T", "--prop", "v=1e400"], "properties", "entity create"),
        (["relation", "update", "relation:r1", "--set", "v=1e400"], "set_properties", "relation update"),
        (["query", "RETURN $v AS v", "--param", "v=1e400"], "params", "query"),
    ],
)
def test_a_flag_value_too_large_for_a_float_fails_instead_of_staying_text(capsys, tmp_path, argv, name, command):
    assert kuzu_main(tmp_path, *argv) == 2
    out, err = capsys.readouterr()
    message = f"{name} cannot hold NaN or Infinity; use a finite number or a string"
    assert (out, err) == ("", cli_error("invalid_argument", message, f"selfgraph {command}"))


def test_selfgraph_log_level_sets_what_the_cli_prints_and_refuses_an_unknown_level(capsys, monkeypatch, tmp_path):
    monkeypatch.setenv("SELFGRAPH_STORE", "sqlite")
    monkeypatch.setenv("SELFGRAPH_URI", str(tmp_path / "cli.sqlite"))
    monkeypatch.delenv("SELFGRAPH_LLM_PROVIDER", raising=False)
    assert main(["entity", "create", "--name", "Ann", "--type", "Person"]) == 0
    monkeypatch.setenv("SELFGRAPH_LOG_LEVEL", "DEBUG")
    capsys.readouterr()
    assert main(["retrieve", "Ann"]) == 0
    err = capsys.readouterr().err
    assert "selfgraph: retrieve: 1 seeds" in err and "Ann" not in err
    monkeypatch.setattr("sys.stdin", io.StringIO("Bob works at Beta."))
    monkeypatch.delenv("SELFGRAPH_LOG_LEVEL")
    assert main(["insert", "text", "-"]) == 0
    assert "selfgraph: basic_extraction:" in capsys.readouterr().err
    monkeypatch.setattr("sys.stdin", io.StringIO("Bob works at Beta."))
    monkeypatch.setenv("SELFGRAPH_LOG_LEVEL", "error")
    assert main(["insert", "text", "-"]) == 0
    assert capsys.readouterr().err == ""
    monkeypatch.setenv("SELFGRAPH_LOG_LEVEL", "loud")
    assert main(["retrieve", "Ann"]) == 2
    assert capsys.readouterr().err.splitlines()[0] == (
        "error[invalid_setting]: log_level must be one of debug, info, warning, error, got 'loud' (from SELFGRAPH_LOG_LEVEL)"
    )


def test_decision_event_time_and_alternatives(capsys):
    g = new_graph()
    t_entities(g, "a", "b", "c")
    cli(g, ["relation", "create", "t:a", "KNOWS", "t:b", "--id", "relation:r1"], capsys)

    create = ["decision", "create", "D", "--id", "decision:d1", "--step", "relation:r1", "--alternative", "t:c"]
    assert (
        cli(g, [*create, "--event-time", "2024-05-06T00:00:00+00:00"], capsys)["event_time"] == "2024-05-06T00:00:00Z"
    )

    update = ["decision", "update", "decision:d1", "--alternative", "t:a", "--alternative", "t:b"]
    for argv in (
        [*update, "--event-time", "2023-01-01T00:00:00+00:00"],
        ["decision", "update", "decision:d1", "--title", "D2"],
    ):
        out = cli(g, argv, capsys)
        assert out["alternative_entities"] == ["t:a", "t:b"]
        assert out["event_time"] == "2023-01-01T00:00:00Z"


def _subcommands(parser):
    return next(a for a in parser._actions if isinstance(a, argparse._SubParsersAction))


@pytest.mark.parametrize(
    ("argv", "env", "message"),
    [
        (["--namespace", ""], {}, "namespace cannot be empty"),
        ([], {"SELFGRAPH_NAMESPACE": " "}, "namespace cannot be empty"),
        ([], {"SELFGRAPH_NAMESPACE": ""}, "namespace cannot be empty"),
        (["--namespace", " x"], {}, "namespace cannot start or end with whitespace"),
        (["--llm-timeout", "-5"], {}, "llm_timeout must be a positive number"),
        (["--llm-concurrency", "0"], {}, "llm_concurrency must be a positive integer"),
        (
            ["--llm-concurrency", "++5"],
            {},
            "error[invalid_setting]: llm_concurrency must be a positive integer, got '++5'",
        ),
        ([], {"SELFGRAPH_LLM_CONCURRENCY": "++5"}, "llm_concurrency must be a positive integer, got '++5'"),
        (["--llm-max-tokens", "0"], {}, "error[invalid_setting]: llm_max_tokens must be a positive integer, got '0'"),
        ([], {"SELFGRAPH_LLM_MAX_TOKENS": "lots"}, "llm_max_tokens must be a positive integer, got 'lots'"),
        (["--llm-concurrency", "\u0665"], {}, "llm_concurrency must be a positive integer"),
        ([], {"SELFGRAPH_LLM_CONCURRENCY": "99999999999999999999"}, "llm_concurrency must be a positive integer"),
        (["--llm-timeout", "1_0"], {}, "llm_timeout must be a positive number"),
        ([], {"SELFGRAPH_LLM_TIMEOUT": "\u0665"}, "llm_timeout must be a positive number"),
        (["--llm-provider", "gemini"], {}, "pass --llm-model"),
        (
            ["--llm-provider", "anthropic", "--llm-model", "gemini/x"],
            {},
            "llm_provider 'anthropic' conflicts with model prefix 'gemini'; pass --llm-provider "
            "(or SELFGRAPH_LLM_PROVIDER) matching the model",
        ),
        (["--uri", ""], {}, "uri cannot be empty"),
        ([], {"SELFGRAPH_URI": ""}, "uri cannot be empty"),
        ([], {"SELFGRAPH_RESOLVER": "bogus"}, "resolver must be one of"),
        ([], {"SELFGRAPH_EXTRACTION": "bogus"}, "got 'bogus' (from SELFGRAPH_EXTRACTION)"),
        ([], {"SELFGRAPH_SCHEMA_MODE": "bogus"}, "schema_mode must be one of"),
        (["--schema", '{"nodes": []}'], {}, "unknown key 'nodes' in schema"),
        (["--prompts", "/nonexistent/prompts.json"], {}, "cannot read '/nonexistent/prompts.json'"),
        (["--prompts", '{"entities": {"system": "s", "user": "x", "version": "1"}}'], {}, "{text}"),
        (
            ["--prompts", '{"entities": {"system": "s", "user": "{text} {bogus}", "version": "1"}}'],
            {},
            "unknown variable {bogus}",
        ),
        (
            [],
            {"SELFGRAPH_PROMPTS": '{"entities": {"system": "s", "user": "{text}"}}'},
            "error[invalid_argument]: invalid prompts: entities.version: field required (from SELFGRAPH_PROMPTS)\n",
        ),
        (["--instructions", "{nope"], {}, "invalid JSON in the inline instructions"),
        (["--instructions", "/nonexistent/instructions.json"], {}, "cannot read"),
        (["--uri", "graph.kuzu"], {}, "this looks like a Kuzu path; pass --store kuzu (or SELFGRAPH_STORE=kuzu)"),
        (["--uri", "./g.sqlite"], {}, "this looks like a SQLite path; pass --store sqlite (or SELFGRAPH_STORE=sqlite)"),
        (["--uri", "g.db"], {}, "'g.db' is not a URI for the 'hydradb' store; this looks like a SQLite path"),
        (["--uri", ":memory:"], {}, "this looks like a SQLite path; pass --store sqlite (or SELFGRAPH_STORE=sqlite)"),
        (["--store", "falkordb", "--uri", "bolt://h:6379"], {}, "the 'falkordb' store expects host:port or a redis://"),
    ],
)
def test_bad_settings_exit_2_before_any_command(capsys, monkeypatch, argv, env, message):
    for var, value in env.items():
        monkeypatch.setenv(var, value)
    for command in ("version", "mcp"):
        assert main([*argv, command]) == 2
        assert message in capsys.readouterr().err


def test_unexpected_cli_errors_are_coded_and_mask_credentials(capsys, monkeypatch):
    uri = "bolt://user:store-secret@db.example:7687"
    base_url = "https://proxy:llm-secret@llm.example/v1"
    for var in ("SELFGRAPH_URI", "SELFGRAPH_STORE", "SELFGRAPH_LLM_BASE_URL"):
        monkeypatch.delenv(var, raising=False)

    async def boom(args, settings):
        raise RuntimeError(f"driver crashed talking to {uri} with {base_url}")

    monkeypatch.setattr(cli_module, "_run_with_diagnostics", boom)
    argv = [
        "--store",
        "neo4j",
        "--uri",
        uri,
        "--llm-provider",
        "openai",
        "--llm-model",
        "m",
        "--llm-base-url",
        base_url,
    ]
    assert main([*argv, "version"]) == 1
    err = capsys.readouterr().err
    assert err.startswith("error[internal_error]:")
    assert "store-secret" not in err and "llm-secret" not in err
    assert "bolt://***@db.example:7687" in err and "https://***@llm.example/v1" in err


def test_init_without_a_local_node_names_the_command_that_starts_it(capsys, monkeypatch, tmp_path):
    for var in ("SELFGRAPH_STORE", "SELFGRAPH_URI", "SELFGRAPH_NAMESPACE"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("PATH", str(tmp_path))
    assert main(["init"]) == 1
    err = capsys.readouterr().err
    assert err.startswith("selfgraph: this folder has no default hydradb store yet, so SelfGraph creates ")
    assert "\nerror[store_not_started]: no HydraDB node is running for this project at bolt://127.0.0.1:" in err
    assert (
        "neither graph-node nor docker is on PATH" in err and "pass --store sqlite (or SELFGRAPH_STORE=sqlite)" in err
    )
    assert main(["--no-start-local", "init"]) == 1
    err = capsys.readouterr().err
    assert "start_local is off; start it with: docker run -d --rm --name selfgraph-hydradb-" in err
    assert (
        "or turn on --start-local (or SELFGRAPH_START_LOCAL) to let SelfGraph start it" in err and "field: store" in err
    )


def test_closed_stdout_pipe_exits_141(capsys, tmp_path):
    entities = [{"type": "T", "name": f"Entity number {i} with a long name"} for i in range(600)]
    assert kuzu_main(tmp_path, "insert", "facts", json_file(tmp_path, "many.json", {"entities": entities})) == 0
    command = [sys.executable, "-m", "selfgraph.cli", "--store", "kuzu", "--uri", str(tmp_path / "cli.kuzu")]
    script = " ".join(f"'{a}'" for a in [*command, "entity", "list", "--limit", "1000"])
    closed = subprocess.run(
        ["bash", "-c", script + ' | head -c 0; echo "status=${PIPESTATUS[0]}"'], capture_output=True, text=True
    )
    assert closed.stdout.strip() == "status=141"
    assert "BrokenPipeError" not in closed.stderr


@pytest.mark.parametrize("closed", [False, True])
@pytest.mark.parametrize("unbuffered", ["", "1"])
def test_a_note_stderr_cannot_take_leaves_the_result_and_exit_code(tmp_path, closed, unbuffered):
    pytest.importorskip("kuzu")
    base = [sys.executable, "-m", "selfgraph.cli", "--store", "kuzu", "--uri", str(tmp_path / "cli.kuzu")]
    src = os.path.dirname(os.path.dirname(os.path.abspath(selfgraph.__file__)))
    env = {**os.environ, "PYTHONPATH": src, "PYTHONUNBUFFERED": unbuffered}
    for argv in (["retrieve", "zebra"], ["schema"]):
        shown = subprocess.run([*base, *argv], capture_output=True, env=env)
        assert shown.stderr.startswith(b"note: ")
        if closed:
            reader, stderr = os.pipe()
            os.close(reader)
        else:
            stderr = os.open(os.devnull, os.O_RDONLY)
        hidden = subprocess.run([*base, *argv], stdout=subprocess.PIPE, stderr=stderr, env=env)
        os.close(stderr)
        assert (hidden.returncode, hidden.stdout) == (shown.returncode, shown.stdout) == (0, shown.stdout)


def test_get_of_a_missing_id_fails_like_delete(capsys, tmp_path):
    for resource in ("entity", "relation", "preference", "decision"):
        missing = "x:missing" if resource == "entity" else f"{resource}:missing"
        assert kuzu_main(tmp_path, resource, "get", missing) == 1
        captured = capsys.readouterr()
        assert captured.out == ""
        assert f"{missing!r} does not exist" in captured.err
        for action in ("get", "delete") if resource != "entity" else ():
            assert kuzu_main(tmp_path, resource, action, "my-id") == 2
            assert f"{resource} id must start with '{resource}:', got 'my-id'" in capsys.readouterr().err


@pytest.mark.parametrize("code", sorted(_USAGE_CODES))
def test_every_input_code_exits_two_whatever_class_raised_it(capsys, monkeypatch, code):
    from selfgraph import StoreError

    def fail(*_args, **_kwargs):
        raise StoreError("a setting is wrong", code=code, field="uri")

    monkeypatch.setattr(cli_module, "check_settings", fail)
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "entity", "list"]) == 2
    err = capsys.readouterr().err
    assert err.startswith(f"error[{code}]: a setting is wrong")
    assert "field: uri" in err


def test_a_cypher_query_limit_exits_two(capsys, tmp_path):
    assert kuzu_main(tmp_path, "query", "RETURN 1 // " + " " * 65_536) == 2
    err = capsys.readouterr().err
    assert err.startswith("error[cypher_query_limit]: ")
    assert "field: query" in err


def test_setting_and_runtime_codes_take_their_own_exit_codes(capsys, tmp_path):
    from selfgraph import NotFoundError

    assert main(["--store", "hydradb", "--uri", "http://127.0.0.1:1", "entity", "list"]) == 2
    assert capsys.readouterr().err.startswith("error[invalid_setting]: ")
    assert kuzu_main(tmp_path, "entity", "get", "person:none") == 1
    assert capsys.readouterr().err.startswith("error[not_found]: ")
    assert NotFoundError("Entity", "person:none").code not in _USAGE_CODES


def test_sqlite_is_a_store_name_with_a_per_project_default_file(capsys, monkeypatch, tmp_path):
    from selfgraph import SQLiteStore, runtime
    from selfgraph._install import missing_store_package

    app = tmp_path / "app"
    (app / ".git").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.chdir(app)
    store = runtime._build_store(runtime.check_settings(runtime.GraphSettings(store="SQLite")))
    digest = hashlib.sha256(os.path.realpath(app).encode()).hexdigest()[:12]
    assert isinstance(store, SQLiteStore)
    assert store.path == str(tmp_path / ".selfgraph" / "projects" / f"app-{digest}.sqlite")
    run(store.close())
    assert missing_store_package("sqlite") is None
    monkeypatch.setenv("SELFGRAPH_STORE", "sqlite")
    monkeypatch.setenv("SELFGRAPH_URI", str(tmp_path / "cli.sqlite"))
    assert main(["--auth", "u:p", "entity", "create", "--name", "Ann", "--type", "Person"]) == 0
    assert "warning: --auth is ignored by store sqlite" in capsys.readouterr().err
    assert main(["--store", "sqlite", "entity", "get", "person:ann"]) == 0
    assert json.loads(capsys.readouterr().out)["id"] == "person:ann"
    assert main(["query", "MATCH (n) RETURN n"]) == 1
    assert "error[unsupported_read]: the sqlite store cannot run Cypher" in capsys.readouterr().err


def test_misspelt_env_warns_and_drop_namespace_refuses(capsys, monkeypatch, tmp_path):
    monkeypatch.setenv("SELFGRAPH_STORE", "sqlite")
    monkeypatch.setenv("SELFGRAPH_URI", str(tmp_path / "typo.sqlite"))
    monkeypatch.setenv("SELFGRAPH_LLM_KEY", "fake")
    for ns, name in (("default", "Ann"), ("work", "Bob")):
        assert main(["--namespace", ns, "entity", "create", "--name", name, "--type", "Person"]) == 0
    capsys.readouterr()
    monkeypatch.setenv("SELFGRAPH_NAMESPAC", "work")
    assert main(["drop-namespace", "--yes"]) == 2
    err = capsys.readouterr().err
    assert err.startswith(
        "error[invalid_setting]: not dropping a namespace: SELFGRAPH_NAMESPAC is not a selfgraph setting and is "
        "ignored; did you mean 'SELFGRAPH_NAMESPACE'?\n"
    )
    assert "field: namespace" in err
    monkeypatch.delenv("SELFGRAPH_NAMESPAC")
    monkeypatch.setenv("SELFGRAPH_READONLY", "1")
    monkeypatch.setenv("SELFGRAPH_API_KEY", "fake")
    monkeypatch.setenv("SELFGRAPH_LLM_API_KEY_ENV", "SELFGRAPH_API_KEY")
    assert main(["namespaces"]) == 0
    listing = capsys.readouterr()
    assert [n["namespace"] for n in json.loads(listing.out)["namespaces"]] == ["default", "work"]
    assert listing.err == (
        "warning: SELFGRAPH_READONLY is not a selfgraph setting and is ignored; did you mean 'SELFGRAPH_READ_ONLY'?\n"
    )


def test_mcp_warns_about_host_port_and_transport_variables(capsys, monkeypatch):
    import selfgraph.mcp.server as srv

    monkeypatch.setattr(srv, "run_stdio", lambda settings, **schedule: None)
    for key in ("HOST", "PORT", "TRANSPORT"):
        monkeypatch.setenv(f"SELFGRAPH_{key}", "x")
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "version"]) == 0
    assert capsys.readouterr().err == ""
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp"]) == 0
    assert capsys.readouterr().err == "".join(
        f"warning: SELFGRAPH_{key.upper()} is not a selfgraph setting and is ignored; did you mean '--{key}'?\n"
        for key in ("host", "port", "transport")
    )


def test_the_migration_message_names_the_kuzu_install_for_a_uv_tool_install_first(capsys, monkeypatch, tmp_path):
    import importlib.util

    pytest.importorskip("kuzu")
    app, tool = tmp_path / "app", tmp_path / "tool"
    (app / ".git").mkdir(parents=True)
    tool.mkdir()
    (tool / "uv-receipt.toml").write_text('[tool]\nrequirements = [{ name = "selfgraph", extras = ["mcp"] }]\n')
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    for key in ("SELFGRAPH_STORE", "SELFGRAPH_URI"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.chdir(app)
    assert main(["--store", "kuzu", "entity", "create", "--name", "Ann", "--type", "Person"]) == 0
    capsys.readouterr()
    real = importlib.util.find_spec
    monkeypatch.setattr(importlib.util, "find_spec", lambda name, *a: None if name == "kuzu" else real(name, *a))
    monkeypatch.setattr(sys, "prefix", str(tool))
    assert main(["entity", "get", "person:ann"]) == 2
    assert (
        '; to copy it into HydraDB run uv tool install "selfgraph[mcp,kuzu]" --force, then selfgraph migrate, then '
        "selfgraph install again for the agents you set up, such as selfgraph install claude; or pass --store kuzu"
    ) in capsys.readouterr().err


def test_no_store_refuses_while_only_the_project_kuzu_file_exists_and_keeps_its_sqlite_file(
    capsys, monkeypatch, tmp_path
):
    from selfgraph import SQLiteStore, runtime
    from selfgraph.stores._local import LocalHydraDBStore

    pytest.importorskip("kuzu")
    app = tmp_path / "app"
    (app / ".git").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    for key in ("SELFGRAPH_STORE", "SELFGRAPH_URI"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.chdir(app)
    kuzu, sqlite = runtime._default_store_path(), runtime._default_store_path("sqlite")
    assert main(["--store", "kuzu", "entity", "create", "--name", "Ann", "--type", "Person"]) == 0
    capsys.readouterr()
    assert main(["entity", "get", "person:ann"]) == 2
    err = capsys.readouterr().err
    assert err.startswith(
        f"error[store_migration_required]: no store is set, so SelfGraph now uses HydraDB, but this project's graph "
        f"is in the Kuzu file {kuzu!r}; to copy it into HydraDB run selfgraph migrate, then selfgraph install again for "
        "the agents you set up, such as selfgraph install claude; or pass --store kuzu (or SELFGRAPH_STORE=kuzu)\n"
    )
    assert "field: store" in err and not os.path.exists(sqlite)
    assert main(["migrate", "--to", sqlite]) == 0
    capsys.readouterr()
    assert main(["entity", "get", "person:ann"]) == 0
    out, err = capsys.readouterr()
    assert json.loads(out)["id"] == "person:ann"
    assert (
        f"this project's graph is in the SQLite file {sqlite!r}, so SelfGraph keeps using it; run selfgraph migrate "
        "to copy it into HydraDB, the default store"
    ) in err
    store = runtime._build_store(runtime.GraphSettings())
    assert isinstance(store, SQLiteStore) and store.path == sqlite
    run(store.close())
    os.makedirs(runtime._default_store_path("hydradb"))
    with open(os.path.join(runtime._default_store_path("hydradb"), "migrated"), "w") as marker:
        marker.write(sqlite)
    store = runtime._build_store(runtime.GraphSettings())
    assert isinstance(store, LocalHydraDBStore)
    run(store.close())


def test_an_empty_sqlite_file_does_not_hide_the_projects_kuzu_graph(capsys, monkeypatch, tmp_path):
    from selfgraph import runtime

    pytest.importorskip("kuzu")
    app = tmp_path / "app"
    (app / ".git").mkdir(parents=True)
    for key in ("HOME", "USERPROFILE"):
        monkeypatch.setenv(key, str(tmp_path))
    for key in ("SELFGRAPH_STORE", "SELFGRAPH_URI"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.chdir(app)
    sqlite, copy = runtime._default_store_path("sqlite"), str(tmp_path / "copy.sqlite")
    assert main(["--store", "kuzu", "entity", "create", "--name", "Ann", "--type", "Person"]) == 0
    assert main(["--store", "sqlite", "entity", "list"]) == 0
    assert os.path.exists(sqlite)
    capsys.readouterr()
    assert main(["entity", "list"]) == 2
    assert "error[store_migration_required]" in capsys.readouterr().err
    assert main(["migrate", "--to", copy]) == 0
    migrated = json.loads(capsys.readouterr().out)
    assert (migrated["from"], len(migrated["namespaces"])) == (runtime._default_store_path(), 1)
    with monkeypatch.context() as env:
        env.setenv("SELFGRAPH_KUZU_BUSY_TIMEOUT", "soon")
        assert main(["migrate", "--to", str(tmp_path / "late.sqlite")]) == 2
    named = "kuzu_busy_timeout must be a non-negative number of seconds, got 'soon' (from SELFGRAPH_KUZU_BUSY_TIMEOUT)"
    assert named in capsys.readouterr().err
    assert main(["--store", "sqlite", "entity", "create", "--name", "Zed", "--type", "Person"]) == 0
    capsys.readouterr()
    assert main(["entity", "list"]) == 0
    assert [e["name"] for e in json.loads(capsys.readouterr().out)["items"]] == ["Zed"]


def test_a_new_default_store_is_named_with_the_stores_of_same_named_folders(capsys, monkeypatch, tmp_path):
    from selfgraph import runtime

    for key in ("HOME", "USERPROFILE"):
        monkeypatch.setenv(key, str(tmp_path))
    paths = []
    for folder in ("a/shop", "b/shop", "b/shop-2"):
        (tmp_path / folder / ".git").mkdir(parents=True)
        monkeypatch.chdir(tmp_path / folder)
        paths.append(runtime._default_store_path("sqlite"))
        assert main(["--store", "sqlite", "entity", "list"]) == 0
        new = f"this folder has no default sqlite store yet, so SelfGraph creates {paths[-1]!r}"
        others = (
            f"; stores of folders named 'shop' exist: {paths[0]!r}; a moved project" if folder == "b/shop" else "\n"
        )
        assert f"selfgraph: {new}{others}" in capsys.readouterr().err
        assert main(["--store", "sqlite", "entity", "list"]) == 0
        assert capsys.readouterr().err == ""


def test_no_store_finds_the_shared_kuzu_file_from_any_project(capsys, monkeypatch, tmp_path):
    from selfgraph import runtime

    pytest.importorskip("kuzu")
    app = tmp_path / "app"
    (app / ".git").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    for key in ("SELFGRAPH_STORE", "SELFGRAPH_URI"):
        monkeypatch.delenv(key, raising=False)
    shared = str(tmp_path / ".selfgraph" / "default.kuzu")
    assert main(["--store", "kuzu", "--uri", shared, "entity", "create", "--name", "Ann", "--type", "Person"]) == 0
    monkeypatch.chdir(app)
    capsys.readouterr()
    assert main(["entity", "get", "person:ann"]) == 2
    assert capsys.readouterr().err.startswith(
        f"error[store_migration_required]: no store is set, so SelfGraph now uses HydraDB, but this project's graph "
        f"is in the Kuzu file {shared!r}; to copy it into HydraDB run selfgraph migrate"
    )
    assert not os.path.exists(runtime._default_store_path("hydradb"))
    assert main(["--store", "kuzu", "entity", "get", "person:ann"]) == 0
    out, err = capsys.readouterr()
    assert (
        json.loads(out)["id"] == "person:ann" and f"this project has no Kuzu file, so SelfGraph opens {shared!r}" in err
    )
    assert not os.path.exists(runtime._default_store_path())
    assert main(["migrate", "--to", str(tmp_path / "out.sqlite")]) == 0
    assert json.loads(capsys.readouterr().out)["from"] == shared


def _file_node(folder, **_):
    """Stand in for the project's local node with a SQLite file in the node's folder.

    @param folder (str): the project's HydraDB folder.
    @return (SQLiteStore): the store holding the node's graph.
    """
    from selfgraph import SQLiteStore

    os.makedirs(folder, exist_ok=True)
    return SQLiteStore(os.path.join(folder, "node.sqlite"))


def test_a_project_started_with_store_hydradb_opens_its_node_beside_the_shared_kuzu_file(capsys, monkeypatch, tmp_path):
    from selfgraph.stores import _local

    for key in ("HOME", "USERPROFILE"):
        monkeypatch.setenv(key, str(tmp_path))
    for key in ("SELFGRAPH_STORE", "SELFGRAPH_URI"):
        monkeypatch.delenv(key, raising=False)
    shared = tmp_path / ".selfgraph" / "default.kuzu"
    shared.parent.mkdir()
    shared.touch()
    monkeypatch.setattr(_local, "LocalHydraDBStore", _file_node)
    for name in ("app", "new"):
        (tmp_path / name / ".git").mkdir(parents=True)
    monkeypatch.chdir(tmp_path / "app")
    capsys.readouterr()
    kuzu = "" if importlib.util.find_spec("kuzu") else f"{install_command('kuzu')}, then "
    assert main(["entity", "get", "person:ann"]) == 2
    assert capsys.readouterr().err.startswith(
        f"error[store_migration_required]: no store is set, so SelfGraph now uses HydraDB, but this project's graph "
        f"is in the Kuzu file {str(shared)!r}; to copy it into HydraDB run {kuzu}selfgraph migrate, then selfgraph install "
        "again for the agents you set up, such as selfgraph install claude; or pass --store kuzu (or "
        "SELFGRAPH_STORE=kuzu); it is the file every project shared in earlier releases, so migrate copies all of it "
        "into this project, or pass --store hydradb (or SELFGRAPH_STORE=hydradb) to start this project empty\n"
    )
    assert main(["--store", "hydradb", "entity", "create", "--name", "Ann", "--type", "Person"]) == 0
    capsys.readouterr()
    assert main(["entity", "get", "person:ann"]) == 0
    assert json.loads(capsys.readouterr().out)["id"] == "person:ann"
    monkeypatch.chdir(tmp_path / "new")
    assert main(["entity", "get", "person:ann"]) == 2
    assert "error[store_migration_required]" in capsys.readouterr().err


def test_a_project_that_started_on_its_node_stays_there_when_its_sqlite_file_appears(capsys, monkeypatch, tmp_path):
    from selfgraph import runtime
    from selfgraph.stores import _local

    app = tmp_path / "app"
    (app / ".git").mkdir(parents=True)
    for key in ("HOME", "USERPROFILE"):
        monkeypatch.setenv(key, str(tmp_path))
    for key in ("SELFGRAPH_STORE", "SELFGRAPH_URI"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.chdir(app)
    monkeypatch.setattr(_local, "LocalHydraDBStore", _file_node)
    assert main(["entity", "create", "--name", "Ann", "--type", "Person"]) == 0
    assert os.path.exists(os.path.join(runtime._default_store_path("hydradb"), "migrated"))
    assert main(["--store", "sqlite", "entity", "create", "--name", "Zed", "--type", "Person"]) == 0
    assert os.path.exists(runtime._default_store_path("sqlite"))
    capsys.readouterr()
    assert main(["entity", "get", "person:ann"]) == 0
    out, err = capsys.readouterr()
    assert json.loads(out)["id"] == "person:ann" and "keeps using it" not in err


def test_init_names_the_projects_sqlite_file_and_warns_that_database_is_ignored(capsys, monkeypatch, tmp_path):
    from selfgraph import runtime

    app = tmp_path / "app"
    (app / ".git").mkdir(parents=True)
    for key in ("HOME", "USERPROFILE"):
        monkeypatch.setenv(key, str(tmp_path))
    for key in ("SELFGRAPH_STORE", "SELFGRAPH_URI", "SELFGRAPH_DATABASE", "SELFGRAPH_NAMESPACE"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.chdir(app)
    assert main(["--store", "sqlite", "entity", "create", "--name", "Ann", "--type", "Person"]) == 0
    capsys.readouterr()
    assert main(["--database", "other", "init"]) == 0
    out, err = capsys.readouterr()
    path = runtime._default_store_path("sqlite")
    assert json.loads(out) == {"ok": True, "store": "sqlite", "namespace": "default", "path": path}
    assert err.startswith("warning: --database is ignored by store sqlite\n") and "so SelfGraph keeps using it" in err


def test_global_flags_after_the_subcommand(capsys, tmp_path):
    pytest.importorskip("kuzu")
    uri = str(tmp_path / "late.kuzu")
    assert (
        main(["entity", "create", "--name", "A", "--type", "T", "--store", "kuzu", "--uri", uri, "--namespace", "n"])
        == 0
    )
    capsys.readouterr()
    assert main(["--store", "kuzu", "--uri", uri, "entity", "get", "t:a", "--namespace", "n"]) == 0
    assert json.loads(capsys.readouterr().out)["id"] == "t:a"
    assert main(["--store", "kuzu", "--uri", uri, "--namespace", "n", "entity", "get", "t:a", "--namespace", "m"]) == 1
    capsys.readouterr()
    assert main(["entity", "get", "t:a", "--bogus"]) == 2
    assert "error[invalid_argument]" in capsys.readouterr().err


def test_a_subcommand_parse_error_names_the_full_command(capsys):
    assert main(["entity", "list", "--limit", "x"]) == 2
    err = capsys.readouterr().err
    assert "command: selfgraph entity list" in err
    assert "--limit expects an integer, got 'x'" in err
    assert main(["--store", "kuzu", "--uri", ":memory:", "entity", "get", "t:a", "--as-of", "now"]) == 2
    assert "command: selfgraph entity get\n" in capsys.readouterr().err


def _selfgraph(args, tmp_path, unbuffered="", **kwargs):
    source = str(pathlib.Path(selfgraph.__file__).parents[1])
    env = {**os.environ, "HOME": str(tmp_path), "SELFGRAPH_TELEMETRY": "false", "PYTHONPATH": source}
    env["PYTHONUNBUFFERED"] = unbuffered
    command = [sys.executable, "-m", "selfgraph", *args]
    streams = {"stdout": subprocess.PIPE, "stderr": subprocess.PIPE, **kwargs}
    return subprocess.run(command, env=env, stdin=subprocess.DEVNULL, text=True, **streams)


def test_mcp_warns_that_host_and_port_need_the_http_transport(tmp_path):
    done = _selfgraph(["--store", "sqlite", "--uri", str(tmp_path / "g.sqlite"), "mcp", "--port", "9999"], tmp_path)
    assert "warning: --port is ignored without --transport http\n" in done.stderr


@pytest.mark.skipif(not os.path.exists("/dev/full"), reason="needs /dev/full")
def test_an_unwritable_stdout_or_a_missing_file_ends_with_one_error_line(tmp_path, capsys, monkeypatch):
    for unbuffered in ("", "1"):
        with open("/dev/full", "w") as full:
            done = _selfgraph(["version"], tmp_path, stdout=full, unbuffered=unbuffered)
        assert (done.returncode, done.stderr) == (1, "error: cannot write the output to stdout (ENOSPC)\n")

    def missing(args, settings):
        raise FileNotFoundError(2, "No such file or directory", "x.pem")

    monkeypatch.setattr("selfgraph.cli._run_with_diagnostics", missing)
    assert main(["version"]) == 2
    assert capsys.readouterr().err == "error: [Errno 2] No such file or directory: 'x.pem'\n"


def test_an_empty_relation_type_filter_is_rejected_instead_of_listing_every_relation(capsys):
    g = new_graph()
    run(g.insert.facts(AB_FACTS))
    assert len(cli(g, ["relation", "list"], capsys)["items"]) == 1
    with pytest.raises(ValidationError, match="^relation type cannot be empty$"):
        cli(g, ["relation", "list", "--type", ""], capsys)


def test_time_flags_share_one_parser(capsys):
    for text in ("2024-01-02T00:00:00Z", "2024-01-02", "2024-01-02T00:00:00", "2024-01-02T01:00:00+01:00"):
        assert parse_time(text, "event_time") == utc(2024, 1, 2)
    for text in ("2024-01-02T00:00:00Z", "2024-01-02T00:00:00z"):
        assert from_iso(text) == utc(2024, 1, 2)
    with pytest.raises(ValidationError, match="invalid now: 'soon' is not an ISO 8601 date or time"):
        parse_time("soon", "now")
    g = fresh_graph("cli-time")
    cli(g, ["entity", "create", "--name", "a", "--type", "T"], capsys)
    cli(g, ["entity", "create", "--name", "b", "--type", "T"], capsys)
    out = cli(g, ["relation", "create", "t:a", "KNOWS", "t:b", "--event-time", "2024-01-02T03:04:05Z"], capsys)
    assert out["event_time"] == "2024-01-02T03:04:05Z"
    with pytest.raises(SelfGraphError) as raised:
        cli(g, ["relation", "create", "t:a", "KNOWS", "t:b", "--event-time", "soon"], capsys)
    assert raised.value.code == "invalid_argument"
    assert raised.value.field == "event_time"


def test_time_arguments_read_one_iso_grammar_on_every_python():
    accepted = {
        "2021-03-04T10:15:00,5": datetime(2021, 3, 4, 10, 15, 0, 500000, tzinfo=timezone.utc),
        "2021-03-04T10:15:00.123456789Z": datetime(2021, 3, 4, 10, 15, 0, 123456, tzinfo=timezone.utc),
        "2021-03-04T10:15:00+0530": datetime(2021, 3, 4, 4, 45, tzinfo=timezone.utc),
        "2021-03-04T10:15:00+05": datetime(2021, 3, 4, 5, 15, tzinfo=timezone.utc),
        "2021-03-04T10:15:00 -05:30:15": datetime(2021, 3, 4, 15, 45, 15, tzinfo=timezone.utc),
    }
    for text, want in accepted.items():
        assert parse_time(text, "as_of") == want, text
    rejected = ["20210304", "2021-W09-4", "2021-063", "2021-03-04T1015", "2021-03-04X10:15:00"]
    rejected += ["2021-03-04T10:15:00+24:00", "2021-03-04T10:15:00+05:60", "2021-03-04T10:15:00\u00a0+05:30"]
    for text in rejected:
        with pytest.raises(ValidationError, match="is not an ISO 8601 date or time"):
            parse_time(text, "as_of")
    schema = {"entities": [{"name": "Company", "properties": [{"name": "founded", "type": "datetime"}]}]}
    g = fresh_graph("iso", schema=schema, schema_mode="strict")
    run(g.entities.create("Acme", "Company", properties={"founded": "2021-03-04T10:15:00+0530"}))
    with pytest.raises(ValidationError):
        run(g.entities.create("Globex", "Company", properties={"founded": "20210304"}))


def test_schema_formats_default_to_neo4j_and_bare_schema_hints(capsys, tmp_path):
    neo = {"node_types": [{"label": "Person", "properties": []}], "relationship_types": [], "patterns": []}
    assert kuzu_main(tmp_path, "schema", "import", json_file(tmp_path, "neo.json", neo)) == 0
    schema = tmp_path / "schema.json"
    schema.write_text(capsys.readouterr().out)
    assert kuzu_main(tmp_path, "--schema", str(schema), "schema", "export") == 0
    assert json.loads(capsys.readouterr().out)["node_types"][0]["label"] == "Person"
    assert kuzu_main(tmp_path, "schema") == 0
    captured = capsys.readouterr()
    assert json.loads(captured.out) is None
    assert "no schema set; pass --schema FILE or SELFGRAPH_SCHEMA" in captured.err


def test_versions_print_one_page(capsys):
    g = fresh_graph("cli-versions")
    t_entities(g, "a", "b")
    rel = cli(g, ["relation", "create", "t:a", "KNOWS", "t:b"], capsys)["id"]
    pref = cli(g, ["preference", "create", "t:a", "likes", "t:b"], capsys)["id"]
    for kind, record in (("relation", rel), ("preference", pref)):
        out = cli(g, [kind, "versions", record], capsys)
        assert ([v["id"] for v in out["items"]], out["next_cursor"]) == ([record], None)


def test_updates_need_a_change_and_clear_named_fields(capsys):
    g = fresh_graph("cli-update")
    t_entities(g, "a", "b")
    rel = cli(g, ["relation", "create", "t:a", "KNOWS", "t:b"], capsys)["id"]
    pref = cli(g, ["preference", "create", "t:a", "likes", "t:b"], capsys)["id"]
    create = ["decision", "create", "D", "--id", "decision:d", "--step", rel, "--summary", "s", "--rationale", "r"]
    cli(g, [*create, "--actor", "t:a", "--event-time", "2024-01-01"], capsys)
    for argv in (
        ["entity", "update", "t:a"],
        ["relation", "update", rel],
        ["preference", "update", pref],
        ["decision", "update", "decision:d"],
    ):
        with pytest.raises(ValidationError, match="nothing to update"):
            cli(g, argv, capsys)
    with pytest.raises(ValidationError, match="cannot both set and clear 'summary'"):
        cli(g, ["decision", "update", "decision:d", "--summary", "x", "--clear", "summary"], capsys)
    out = cli(g, ["decision", "update", "decision:d", "--clear", "summary", "--clear", "actor_entity"], capsys)
    assert (out["summary"], out["actor_entity"], out["rationale"]) == (None, None, "r")
    out = cli(g, ["decision", "update", "decision:d", "--clear", "event_time"], capsys)
    assert out["event_time"] is None
    out = cli(g, ["decision", "update", "decision:d", "--alternative", "t:b"], capsys)
    assert out["alternative_entities"] == ["t:b"]
    out = cli(g, ["decision", "update", "decision:d", "--clear", "alternative_entities"], capsys)
    assert (out["alternative_entities"], [s["relation_id"] for s in out["steps"]]) == ([], [rel])
    assert cli(g, ["decision", "update", "decision:d", "--clear", "steps"], capsys)["steps"] == []
    with pytest.raises(ValidationError, match="preferences.update cannot both set and clear 'strength'"):
        cli(g, ["preference", "update", pref, "--strength", "1", "--clear", "strength"], capsys)
    graph, calls = preference_update_recorder()
    args = build_parser().parse_args(["preference", "update", "preference:p", "--clear", "strength"])
    run(args.func(graph, args))
    assert calls == [("preference:p", {"clear": ["strength"]})]


def test_store_settings_warnings_params_and_inline_schema(capsys, tmp_path, monkeypatch):
    monkeypatch.delenv("SELFGRAPH_STORE", raising=False)
    assert kuzu_main(tmp_path, "--database", "x", "--auth", "u:p", "init") == 0
    err = capsys.readouterr().err
    assert "warning: --database is ignored by store kuzu" in err
    assert "warning: --auth is ignored by store kuzu" in err
    assert kuzu_main(tmp_path, "query", "RETURN $a AS a, '$b' AS b") == 2
    assert "missing parameter $a" in capsys.readouterr().err
    assert kuzu_main(tmp_path, "query", "RETURN $a AS a", "--param", "a=1", "--param", "b=2") == 0
    assert json.loads(capsys.readouterr().out)["rows"] == [{"a": 1}]


def test_query_error_escapes_control_characters(tmp_path, capsys):
    assert kuzu_main(tmp_path, "query", "RETURN (\x1b[2J") == 1
    err = capsys.readouterr().err
    assert "\x1b" not in err
    assert "\\x1b" in err
    schema = json.dumps({"entities": [{"name": "Person"}]})
    assert kuzu_main(tmp_path, "--schema", schema, "schema") == 0
    assert json.loads(capsys.readouterr().out)["entities"][0]["name"] == "Person"


def test_query_rejects_an_empty_kuzu_param_with_the_parameter_field(capsys, tmp_path):
    assert kuzu_main(tmp_path, "query", "RETURN $x AS x", "--param", "x=[]") == 2
    assert capsys.readouterr().err == cli_error(
        "invalid_argument",
        "parameter 'x' is an empty list, which Kuzu cannot type; pass a non-empty list",
        "selfgraph query",
        "x",
    )


def test_bad_facts_and_schema_files_fail_cleanly_and_warnings_reach_stderr(capsys, tmp_path):
    bad = json_file(tmp_path, "bad.json", {"entities": [{"type": "P"}, {"name": 3, "type": "P"}]})
    assert kuzu_main(tmp_path, "insert", "facts", bad) == 2
    message = "invalid facts:\n  entities[0].name: field required\n  entities[1].name: expected string"
    expected = cli_error("invalid_argument", message, "selfgraph insert facts", field="entities[0].name")
    assert capsys.readouterr().err == expected
    schema = json_file(tmp_path, "schema.json", {"entities": [{"name": "Person"}]})
    assert kuzu_main(tmp_path, "schema", "import", schema) == 2
    assert "looks like a SelfGraph schema, not a Neo4j one" in capsys.readouterr().err
    facts = json_file(
        tmp_path, "facts.json", {"entities": [{"name": "B", "type": "Company"}, {"name": "C", "type": "Company"}]}
    )
    assert kuzu_main(tmp_path, "--schema", schema, "insert", "facts", facts) == 0
    captured = capsys.readouterr()
    hint = f"hint: {WARNING_HINTS['unknown_entity_type']}"
    assert captured.err == (
        f"selfgraph: unknown_entity_type: entity company:b has unknown type 'Company'\n{hint}\n"
        "selfgraph: unknown_entity_type: entity company:c has unknown type 'Company'\n"
    )
    assert json.loads(captured.out)["warnings"][0]["code"] == "unknown_entity_type"


def test_null_facts_file_fails_cleanly(capsys, tmp_path):
    null = json_file(tmp_path, "null.json", None)
    assert kuzu_main(tmp_path, "insert", "facts", null) == 2
    expected = cli_error("invalid_argument", "invalid facts: expected object", "selfgraph insert facts")
    assert capsys.readouterr().err == expected


def test_facts_file_reads_a_text_year_and_rejects_a_text_strength_like_typescript(capsys, tmp_path):
    rel = {"from_entity": "person:ann", "type": "JOINED", "to_entity": "company:acme", "event_time": "2021"}
    pref = {"subject_entity": "person:ann", "key": "k", "value_entity": "company:acme", "strength": "0.9"}
    bad = json_file(tmp_path, "bad.json", {"relations": [rel], "preferences": [pref]})
    assert kuzu_main(tmp_path, "insert", "facts", bad) == 2
    err = capsys.readouterr().err
    assert err.startswith("error[invalid_argument]: invalid facts: preferences[0].strength: expected number\n")


def test_relation_update_aliases_and_dry_run_plans_omit_deleted(capsys):
    g = new_graph()
    t_entities(g, "a", "b")
    cli(g, ["relation", "create", "t:a", "KNOWS", "t:b", "--id", "relation:r1", "--prop", "x=1"], capsys)
    out = cli(g, ["relation", "update", "relation:r1", "--prop", "w=2", "--remove-prop", "x"], capsys)
    assert out["properties"] == {"w": 2}
    assert "deleted" not in cli(g, ["maintenance", "dedupe-relations"], capsys)
    assert cli(g, ["maintenance", "dedupe-relations"], capsys)["dry_run"] is True
    plan = cli(g, ["maintenance", "prune", "--min-relevance", "0.5"], capsys)
    assert "deleted" not in plan and plan["dry_run"] is True
    assert "deleted" in cli(g, ["maintenance", "dedupe-relations", "--apply"], capsys)


def test_surface_hints_flag_errors_and_iso_times(capsys, tmp_path, monkeypatch):
    for key in ("SELFGRAPH_LLM_PROVIDER", "SELFGRAPH_LLM_MODEL", "SELFGRAPH_RESOLVER"):
        monkeypatch.delenv(key, raising=False)
    assert kuzu_main(tmp_path, "--resolver", "llm", "entity", "list") == 2
    err = capsys.readouterr().err
    assert "pass --llm-provider and --llm-model (or SELFGRAPH_LLM_*)" in err and "llm=" not in err
    assert kuzu_main(tmp_path, "insert", "text", "Acme acquired Globex.") == 0
    captured = capsys.readouterr()
    assert "for model-based extraction, pass --llm-provider and --llm-model" in captured.err
    assert "llm=" not in captured.err
    assert "pass --llm-provider" in json.loads(captured.out)["warnings"][0]["message"]
    assert kuzu_main(tmp_path, "maintenance", "prune", "--older-than", "2999-01-01") == 2
    assert "older_than 2999-01-01T00:00:00Z is in the future" in capsys.readouterr().err
    assert kuzu_main(tmp_path, "entity", "create", "--name", "a", "--type", "T", "--prop", '{"x":1}') == 2
    assert "--prop expects KEY=VALUE, got '{\"x\":1}'" in capsys.readouterr().err
    assert kuzu_main(tmp_path, "insert", "text", "Ann.", "--metadata", "{notjson") == 2
    assert "invalid JSON in --metadata" in capsys.readouterr().err
    monkeypatch.setenv("SELFGRAPH_DATABASE", "x")
    monkeypatch.setenv("SELFGRAPH_AUTH", "u:p")
    assert kuzu_main(tmp_path, "init") == 0
    assert "ignored" not in capsys.readouterr().err
    assert kuzu_main(tmp_path, "retrieve", "--seeds", "embeddings", "Ada") == 2
    err = capsys.readouterr().err
    assert "seeds 'embeddings' needs an embedder: the CLI cannot take one; use --seeds bm25 or synonyms" in err
    assert "pass embedder=" not in err


def test_export_obsidian_reports_a_filesystem_error_with_a_code(capsys, tmp_path):
    g = fresh_graph("export-error")
    run(g.entities.create("Ada", "Person"))
    parent = tmp_path / "notes"
    parent.write_text("not a directory")
    target = parent / "nested"
    capsys.readouterr()

    with pytest.raises(SelfGraphError) as raised:
        cli(g, ["export", "obsidian", str(target)], capsys)
    assert raised.value.code == "invalid_argument"
    assert raised.value.field == "directory"
    assert str(raised.value) == f"cannot write the vault to {str(target)!r}: not a directory"


def test_export_obsidian_names_a_file_parent_not_a_directory_when_the_os_reports_it_as_existing(
    capsys, monkeypatch, tmp_path
):
    g = fresh_graph("export-file-parent")
    run(g.entities.create("Ada", "Person"))
    parent = tmp_path / "notes"
    parent.write_text("not a directory")
    target = parent / "nested"
    capsys.readouterr()

    def parent_exists(self, *args, **kwargs):
        raise FileExistsError(errno.EEXIST, "Cannot create a file when that file already exists", str(parent))

    with monkeypatch.context() as patched:
        patched.setattr(pathlib.Path, "mkdir", parent_exists)
        with pytest.raises(SelfGraphError) as raised:
            cli(g, ["export", "obsidian", str(target)], capsys)
    assert (raised.value.code, raised.value.field) == ("invalid_argument", "directory")
    assert str(raised.value) == f"cannot write the vault to {str(target)!r}: not a directory"
    with pytest.raises(SelfGraphError) as raised:
        cli(g, ["export", "obsidian", str(parent)], capsys)
    assert str(raised.value) == f"cannot write the vault to {str(parent)!r}: file exists"


def test_export_obsidian_refuses_a_non_empty_directory_and_force_removes_only_its_own_stale_notes(capsys, tmp_path):
    g = fresh_graph("export-force")
    run(g.entities.create("Ann", "Person"))
    run(g.entities.create("Bob", "Person"))
    vault = tmp_path / "vault"
    vault.mkdir()
    (vault / "Ann.md").write_text("my notes")
    capsys.readouterr()

    with pytest.raises(SelfGraphError) as raised:
        cli(g, ["export", "obsidian", str(vault)], capsys)
    assert (raised.value.code, raised.value.field) == ("invalid_argument", "directory")
    assert str(raised.value) == (
        f"cannot write the vault to {str(vault)!r}: the directory is not empty; pass --force to write into it"
    )
    assert (vault / "Ann.md").read_text() == "my notes"

    assert cli(g, ["export", "obsidian", str(vault), "--force"], capsys) == {
        "directory": str(vault),
        "notes": 2,
        "removed": 0,
        "kept": [],
    }
    recorded = {name: hashlib.sha256((vault / name).read_bytes()).hexdigest() for name in ("Ann.md", "Bob.md")}
    assert json.loads((vault / ".selfgraph-export.json").read_text()) == {"notes": recorded}
    (vault / "Mine.md").write_text("hand written")
    (tmp_path / "outside.md").write_text("outside")
    recorded |= {"Mine2.md": "", "../outside.md": hashlib.sha256(b"outside").hexdigest()}
    (vault / ".selfgraph-export.json").write_text(json.dumps({"notes": recorded}))
    run(g.entities.delete("person:bob"))

    assert cli(g, ["export", "obsidian", str(vault), "--force"], capsys)["removed"] == 1
    assert sorted(p.name for p in vault.iterdir()) == [".selfgraph-export.json", "Ann.md", "Mine.md"]
    assert (tmp_path / "outside.md").read_text() == "outside"


def test_export_obsidian_force_keeps_and_names_an_edited_note_whose_entity_is_gone(capsys, tmp_path):
    g = fresh_graph("export-edited")
    run(g.entities.create("Ann", "Person"))
    run(g.entities.create("Bob", "Person"))
    vault = tmp_path / "vault"
    cli(g, ["export", "obsidian", str(vault)], capsys)
    with (vault / "Bob.md").open("a") as note:
        note.write("my own line\n")
    edited = (vault / "Bob.md").read_text()
    run(g.entities.delete("person:ann"))
    run(g.entities.delete("person:bob"))

    result = {"directory": str(vault), "notes": 0, "removed": 1, "kept": ["Bob.md"]}
    assert cli(g, ["export", "obsidian", str(vault), "--force"], capsys) == result
    assert sorted(p.name for p in vault.iterdir()) == [".selfgraph-export.json", "Bob.md"]
    assert (vault / "Bob.md").read_text() == edited

    assert cli(g, ["export", "obsidian", str(vault), "--force"], capsys) == {**result, "removed": 0, "kept": []}
    assert (vault / "Bob.md").read_text() == edited


@pytest.mark.skipif(sys.platform == "win32", reason="pipes and file modes are POSIX")
def test_export_obsidian_force_keeps_a_stale_note_it_cannot_read_or_that_is_now_a_link_or_pipe(capsys, tmp_path):
    g = fresh_graph("export-replaced")
    names = ("Ann", "Bob", "Cy", "Dee", "Eve")
    for name in names:
        run(g.entities.create(name, "Person"))
    vault = tmp_path / "vault"
    cli(g, ["export", "obsidian", str(vault)], capsys)
    for name in ("Ann", "Cy", "Dee"):
        (vault / f"{name}.md").unlink()
    (vault / "Ann.md").symlink_to("Bob.md")
    (vault / "Cy.md").symlink_to("missing.md")
    os.mkfifo(vault / "Dee.md")
    (vault / "Eve.md").chmod(0)
    for name in names:
        run(g.entities.delete(f"person:{name.lower()}"))

    kept = ["Ann.md", "Cy.md", "Dee.md", *(["Eve.md"] if os.geteuid() else [])]
    result = {"directory": str(vault), "notes": 0, "removed": 5 - len(kept), "kept": kept}
    assert cli(g, ["export", "obsidian", str(vault), "--force"], capsys) == result
    assert sorted(p.name for p in vault.iterdir()) == [".selfgraph-export.json", *kept]
    assert cli(g, ["export", "obsidian", str(vault), "--force"], capsys) == {**result, "removed": 0, "kept": []}


def test_export_obsidian_creates_a_missing_directory_for_an_empty_namespace(capsys, tmp_path):
    vault = tmp_path / "new" / "vault"

    assert cli(fresh_graph("export-empty"), ["export", "obsidian", str(vault)], capsys) == {
        "directory": str(vault),
        "notes": 0,
        "removed": 0,
        "kept": [],
    }
    assert json.loads((vault / ".selfgraph-export.json").read_text()) == {"notes": {}}


def test_export_obsidian_force_skips_recorded_notes_behind_a_symlinked_folder(capsys, tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.md").write_text("secret")
    vault = tmp_path / "vault"
    vault.mkdir()
    (vault / "link").symlink_to(outside, target_is_directory=True)
    digest = hashlib.sha256(b"secret").hexdigest()
    (vault / ".selfgraph-export.json").write_text(json.dumps({"notes": {"link/secret.md": digest}}))

    result = cli(fresh_graph("export-symlink"), ["export", "obsidian", str(vault), "--force"], capsys)
    assert result == {"directory": str(vault), "notes": 0, "removed": 0, "kept": []}
    assert (outside / "secret.md").read_text() == "secret"


@pytest.mark.parametrize("planted", ["Ann.md", ".selfgraph-export.json", "dangling"])
def test_export_obsidian_force_refuses_a_note_whose_link_points_outside_the_vault(capsys, tmp_path, planted):
    g = fresh_graph(f"export-escape-{planted}")
    run(g.entities.create("Ann", "Person"))
    outside = tmp_path / "outside.txt"
    outside.write_text("precious")
    vault = tmp_path / "vault"
    vault.mkdir()
    name, target = ("Ann.md", tmp_path / "missing.md") if planted == "dangling" else (planted, outside)
    (vault / name).symlink_to(target)
    capsys.readouterr()

    with pytest.raises(SelfGraphError) as raised:
        cli(g, ["export", "obsidian", str(vault), "--force"], capsys)
    assert (raised.value.code, raised.value.field) == ("invalid_argument", "directory")
    assert str(raised.value) == f"cannot write the vault to {str(vault)!r}: {name!r} resolves outside it"
    assert outside.read_text() == "precious"
    assert not (tmp_path / "missing.md").exists()


def test_a_non_utf8_input_file_reports_a_coded_error(capsys, tmp_path):
    pytest.importorskip("kuzu")
    bad = tmp_path / "schema.json"
    bad.write_bytes(b"\xff\xfe{")

    assert main(["--schema", str(bad), "entity", "list"]) == 2
    err = capsys.readouterr().err
    assert (
        f"error[invalid_argument]: cannot read {str(bad)!r}: not valid UTF-8; save the file as UTF-8 and try again"
    ) in err
    assert "field: schema" in err
    assert "Traceback" not in err


def test_a_yaml_schema_file_says_the_schema_must_be_json(capsys, tmp_path):
    pytest.importorskip("kuzu")
    bad = tmp_path / "schema.yaml"
    bad.write_text("entities: []\n")

    assert main(["--schema", str(bad), "entity", "list"]) == 2
    err = capsys.readouterr().err
    assert f"invalid JSON in {str(bad)!r} (the schema file must be JSON): Expecting value" in err


def test_a_non_utf8_stdin_schema_reports_a_coded_error_under_surrogateescape():
    pytest.importorskip("kuzu")
    import selfgraph

    src = os.path.dirname(os.path.dirname(os.path.abspath(selfgraph.__file__)))
    env = {**os.environ, "PYTHONPATH": src, "PYTHONIOENCODING": "utf-8:surrogateescape"}
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "selfgraph.cli",
            "--store",
            "kuzu",
            "--uri",
            ":memory:",
            "--schema",
            "-",
            "entity",
            "list",
        ],
        input=b"\xff\xfe{",
        capture_output=True,
        env=env,
    )
    assert result.returncode == 2, result.stderr
    err = result.stderr.decode("utf-8", "replace")
    assert "error[invalid_argument]: cannot read '-': not valid UTF-8" in err
    assert "field: schema" in err
    assert "Traceback" not in err


def test_a_stderr_closed_at_start_still_runs_the_command(monkeypatch, capsys):
    monkeypatch.setenv("SELFGRAPH_TELEMETRY", "false")
    monkeypatch.setattr(sys, "stderr", None)
    try:
        assert main(["version"]) == 0
        assert sys.stderr.name == os.devnull
    finally:
        if sys.stderr is not None:
            sys.stderr.close()
    assert json.loads(capsys.readouterr().out) == {"selfgraph": selfgraph.__version__}


def test_a_piped_stdout_is_utf8_when_the_locale_encoding_is_not(tmp_path):
    pytest.importorskip("kuzu")
    src = os.path.dirname(os.path.dirname(os.path.abspath(selfgraph.__file__)))
    env = {k: v for k, v in os.environ.items() if k != "PYTHONUTF8"}
    env.update({"PYTHONPATH": src, "PYTHONIOENCODING": "cp1252"})
    base = [sys.executable, "-m", "selfgraph.cli", "--store", "kuzu", "--uri", str(tmp_path / "g.kuzu")]

    def run_cli(*args, stdin=None):
        return subprocess.run([*base, *args], input=stdin, capture_output=True, env=env)

    names = {"org:omega": "Ωmega Корп", "person:zoe": "Zoë"}
    facts = {"entities": [{"id": key, "type": key.split(":")[0], "name": name} for key, name in names.items()]}
    inserted = run_cli("insert", "facts", "-", stdin=json.dumps(facts, ensure_ascii=False).encode("utf-8"))
    assert inserted.returncode == 0, inserted.stderr
    listed = run_cli("entity", "list")
    assert listed.returncode == 0, listed.stderr
    assert {item["id"]: item["name"] for item in json.loads(listed.stdout.decode("utf-8"))["items"]} == names
    missing = run_cli("entity", "get", "Ω:missing")
    assert missing.returncode == 1
    assert "Entity 'Ω:missing' does not exist" in missing.stderr.decode("utf-8")


@pytest.mark.parametrize(
    ("argv", "code", "field", "text"),
    [
        (["entity", "list", "--limit", "x"], "invalid_argument", "limit", "--limit expects an integer, got 'x'"),
        (["retrieve", "Ada", "--k", "1.5"], "invalid_argument", "k", "--k expects an integer, got '1.5'"),
        (
            ["preference", "create", "--strength", "x"],
            "invalid_argument",
            "strength",
            "--strength expects a number, got 'x'",
        ),
        (
            ["diff", "--since", "nope"],
            "invalid_argument",
            "since",
            "invalid since: 'nope' is not an ISO 8601 date or time",
        ),
        (
            ["--store", "bogus", "entity", "list"],
            "invalid_setting",
            "store",
            "--store got 'bogus'; choose from neo4j, cypher, memgraph",
        ),
        (
            ["--store", "kuzu", "--uri", ":memory:", "preference", "create", "--stance", "bogus"],
            "invalid_argument",
            "stance",
            "--stance got 'bogus'; choose from preference, disinterest",
        ),
    ],
)
def test_typed_and_choice_flags_report_the_same_coded_error_as_typescript(capsys, argv, code, field, text):
    args = argv if argv[0] == "--store" else ["--store", "kuzu", "--uri", ":memory:", *argv]
    if any(flag in argv for flag in ("--limit", "--k", "--strength", "--since")):
        pytest.importorskip("kuzu")
    assert main(args) == 2
    err = capsys.readouterr().err
    assert err.startswith(f"error[{code}]: {text}")
    assert f"field: {field}" in err
    assert "usage:" not in err


ENTITY_ACTIONS = (
    "create, delete, delete-many, evidence, find, get, list, merge, merges, retype, unmerge, update, update-many"
)


@pytest.mark.parametrize(
    ("argv", "text", "command", "field"),
    [
        (
            ["relation", "list", "--from-entity", "person:ann"],
            "unknown option '--from-entity'",
            "relation list",
            "from_entity",
        ),
        (["entity", "list", "--limt", "5"], "unknown option '--limt'; did you mean '--limit'?", "entity list", "limt"),
        (["--bogus=1", "entity", "list"], "unknown option '--bogus'", "entity list", "bogus"),
        (["entity", "find", "Ada", "--nam", "other"], "unknown option '--nam'", "entity find", "nam"),
        (
            ["entity", "find", "Ada", "--lim", "1"],
            "unknown option '--lim'; did you mean '--limit'?",
            "entity find",
            "lim",
        ),
        (["relation", "list", "extra"], "unexpected argument 'extra'", "relation list", None),
        (["relation", "list", "--", "extra"], "unexpected argument 'extra'", "relation list", None),
        (
            ["maintenance", "migrate-attributes", "Person", "drop", "--bogus"],
            "unknown option '--bogus'",
            "maintenance migrate-attributes",
            "bogus",
        ),
        (["entity", "frobnicate"], f"unknown command 'frobnicate'; choose from {ENTITY_ACTIONS}", "entity", None),
        (["entity"], f"missing command; choose from {ENTITY_ACTIONS}", "entity", None),
    ],
)
def test_unknown_flags_arguments_and_commands_report_the_same_coded_error_as_typescript(
    capsys, argv, text, command, field
):
    assert main(argv) == 2
    out, err = capsys.readouterr()
    assert (out, err) == ("", cli_error("invalid_argument", text, f"selfgraph {command}", field))


@pytest.mark.parametrize(
    ("argv", "command", "field"),
    [
        (["--bogus", "x"], "selfgraph", "bogus"),
        (["--limt", "--store", "sqlite", "x"], "selfgraph", "limt"),
        (["entity", "--bogus", "x"], "selfgraph entity", "bogus"),
    ],
)
def test_an_unknown_flag_before_the_command_is_reported_instead_of_its_value(capsys, argv, command, field):
    assert main(argv) == 2
    out, err = capsys.readouterr()
    assert (out, err) == ("", cli_error("invalid_argument", f"unknown option '--{field}'", command, field))


def test_arguments_that_are_not_utf8_are_rejected_before_the_command_runs(capsys, tmp_path):
    base = ["--store", "sqlite", "--uri", str(tmp_path / "g.sqlite")]
    for argv, field, command in (
        (["retrieve", "caf\udce9"], "query", "retrieve"),
        (["entity", "list", "--type", "caf\udce9"], "type", "entity list"),
    ):
        assert main([*base, *argv]) == 2
        out, err = capsys.readouterr()
        assert (out, err) == (
            "",
            cli_error("invalid_argument", f"{field} is not valid UTF-8", f"selfgraph {command}", field),
        )


def test_version_and_help_text(capsys):
    for flag in ("--version", "-V"):
        with pytest.raises(SystemExit) as exc:
            main([flag])
        assert exc.value.code == 0
        assert capsys.readouterr().out.strip() == selfgraph.__version__
    with pytest.raises(SystemExit):
        main(["mcp", "--help"])
    out = capsys.readouterr().out
    assert "--store" in out and "--schema" in out and "default: server default" in out
    top = _subcommands(build_parser())
    for group in ("entity", "relation", "preference", "decision"):
        sub = _subcommands(top.choices[group])
        helps = {a.dest: a.help for a in sub._choices_actions}
        assert set(helps) == set(sub.choices)
        assert all(helps.values()), helps
    helps = {a.dest: a.help for a in top._choices_actions}
    assert helps["maintenance"] == (
        "score relevance (decay), prune once or on a schedule (run), deduplicate relations, "
        "migrate-attributes, rename-type, or list duplicate-entities"
    )

    def flag_help(group, action, flag):
        return _subcommands(top.choices[group]).choices[action]._option_string_actions[flag].help

    assert flag_help("entity", "list", "--name") == "exact, case-sensitive match on the current name"
    assert flag_help("entity", "update", "--type") == (
        "change the type's case or spacing only; use entity retype for a new type"
    )
    assert "ignored if absent" in flag_help("relation", "update", "--remove")
    assert "KEY=VALUE, VALUE parsed as JSON" in flag_help("entity", "create", "--prop")
    assert "zip='\"12345\"' keeps text" in flag_help("entity", "create", "--prop")
    assert "\nschema import" in top.choices["schema"].format_help()


def test_exit_codes_and_context_only(capsys, tmp_path):
    assert kuzu_main(tmp_path, "insert", "facts", str(tmp_path / "nofile.json")) == 2
    capsys.readouterr()
    assert kuzu_main(tmp_path, "retrieve", "x", "--depth", "-1", "--k", "0", "--budget-tokens", "0") == 2
    assert capsys.readouterr().err == cli_error(
        "invalid_argument", "depth must be >= 0, got -1", "selfgraph retrieve", "depth"
    )
    assert kuzu_main(tmp_path, "retrieve", "x", "--k", "0") == 2
    assert capsys.readouterr().err == cli_error("invalid_argument", "k must be >= 1, got 0", "selfgraph retrieve", "k")
    facts = json_file(tmp_path, "ab.json", AB_FACTS)
    assert kuzu_main(tmp_path, "insert", "facts", facts) == 0
    capsys.readouterr()
    assert kuzu_main(tmp_path, "retrieve", "A", "--context-only") == 0
    out = capsys.readouterr().out
    assert out.strip() and not out.startswith("{")
    assert kuzu_main(tmp_path, "decision", "create", "No steps") == 0
    assert json.loads(capsys.readouterr().out)["steps"] == []


def test_multi_chunk_llm_insert_prints_progress_on_stderr(capsys, tmp_path, monkeypatch):
    monkeypatch.setattr(selfgraph.runtime, "_build_llm", lambda settings: extracting_llm([("Person", "Alice")]))
    text = "Alice met Bob near the old river bridge at dawn. " * 600
    assert kuzu_main(tmp_path, "insert", "text", text) == 0
    err = capsys.readouterr().err
    assert "selfgraph: extracting chunk 1/" in err and "selfgraph: extracting chunk 2/" in err


def test_a_failed_extraction_call_is_printed_once(capsys, tmp_path, monkeypatch):
    llm = extracting_llm([("Person", "Ann")])
    llm.responses["_RelationsOut"] = TimeoutError("relations call timed out")
    monkeypatch.setattr(selfgraph.runtime, "_build_llm", lambda settings: llm)
    assert kuzu_main(tmp_path, "insert", "text", "Ann prefers HydraDB.") == 0
    assert capsys.readouterr().err.count("extraction_partial_failure: relations extraction failed") == 1


def test_a_dropped_basic_extraction_item_is_printed_once(capsys, tmp_path):
    text = "The United States Department Of Health And Human Services Office sent Ann a letter."
    assert kuzu_main(tmp_path, "insert", "text", text) == 0
    assert capsys.readouterr().err.count("extraction_partial_failure: dropped an extracted entity") == 1


def test_evidence_commands_and_parity_flags(capsys, tmp_path):
    g = fresh_graph("cli-parity")
    path = json_file(tmp_path, "ab.json", AB_FACTS)
    for source in ("s1", "s2"):
        out = cli(g, ["insert", "facts", path, "--source-id", source, "--event-time", "2020-05-01"], capsys)
        assert out["relations"][0]["event_time"] == "2020-05-01T00:00:00Z"
    page = cli(g, ["entity", "evidence", "t:a", "--limit", "1"], capsys)
    rest = cli(g, ["entity", "evidence", "t:a", "--cursor", page["next_cursor"]], capsys)
    assert sorted(e["source_id"] for e in page["items"] + rest["items"]) == ["s1", "s2"]
    evidence = '{"source_id": "doc-1", "quote": "A knows B"}'
    cli(g, ["relation", "update", "relation:ab", "--set", "w=2", "--evidence", evidence], capsys)
    quotes = {e["source_id"]: e["quote"] for e in cli(g, ["relation", "evidence", "relation:ab"], capsys)["items"]}
    assert quotes == {"s1": None, "s2": None, "doc-1": "A knows B"}
    assert [
        v["revision"] for v in cli(g, ["relation", "versions", "relation:ab", "--oldest-first"], capsys)["items"]
    ] == [1, 2]
    created = cli(g, ["relation", "create", "t:b", "LIKES", "t:a", "--evidence", f"[{evidence}]"], capsys)
    assert cli(g, ["relation", "evidence", created["id"]], capsys)["items"][0]["source_id"] == "doc-1"
    result = cli(g, ["retrieve", "who", "knows", "B", "--k", "5"], capsys)
    assert result["query"] == "who knows B"
    assert _metadata(["a=1", '{"b": "x"}', "c=text"]) == {"a": 1, "b": "x", "c": "text"}
    with pytest.raises(ValidationError, match="--metadata expects KEY=VALUE, got 'nope'"):
        _metadata(["nope"])
    args = build_parser().parse_args(["preference", "list", "--key", "db", "--stance", "disinterest"])
    assert (args.key, args.stance) == ("db", "disinterest")


@pytest.mark.parametrize(
    "flags",
    [
        ["--prop", "__proto__=1"],
        ["--prop", 'nested={"items":[{"__proto__":"x"}]}'],
        ["--external-id", "__proto__=x"],
    ],
)
def test_cli_rejects_proto_keys(capsys, tmp_path, flags):
    assert kuzu_main(tmp_path, "entity", "create", "--name", "Proto", "--type", "Person", *flags) == 2
    assert "property and external id keys cannot be '__proto__'" in capsys.readouterr().err


def test_issue_1296_insert_text_skips_a_source_that_already_holds_the_text_unless_forced(capsys):
    g = new_graph()
    args = ["insert", "text", "Acme Corp hired Jane Doe.", "--source-id", "note"]
    assert cli(g, args, capsys)["relations"]
    again = cli(g, args, capsys)
    assert again["relations"] == [] and [w["code"] for w in again["warnings"]] == ["source_unchanged"]
    assert cli(g, [*args, "--force"], capsys)["relations"]


def test_update_many_and_delete_many_change_several_items_in_one_call(capsys, tmp_path):
    g = fresh_graph("cli-bulk")
    run(g.insert.facts(AB_FACTS))
    updates = json_file(tmp_path, "updates.json", [{"id": "t:a", "aliases": ["Ay"]}, {"id": "t:b", "aliases": ["Bee"]}])
    assert [e["aliases"] for e in cli(g, ["entity", "update-many", updates], capsys)] == [["Ay"], ["Bee"]]
    rel = json_file(tmp_path, "rel.json", [{"id": "relation:ab", "set_properties": {"since": 2020}}])
    assert cli(g, ["relation", "update-many", rel], capsys)[0]["properties"]["since"] == 2020
    assert cli(g, ["relation", "delete-many", "relation:ab", "relation:zz"], capsys)["deleted_relation_versions"] == 2
    assert cli(g, ["entity", "delete-many", "t:a", "t:b", "t:zz"], capsys)["deleted_entities"] == 2


def test_mcp_started_on_a_terminal_says_on_stderr_that_it_serves_over_stdio(capsys, monkeypatch):
    from selfgraph.mcp import server

    monkeypatch.setattr(server, "run_stdio", lambda settings, **schedule: None)
    for tty in (True, False):
        monkeypatch.setattr(sys.stdin, "isatty", lambda tty=tty: tty)
        assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp"]) == 0
    assert capsys.readouterr().err == (
        "selfgraph mcp: serving MCP over stdio, waiting for a client on stdin; run `selfgraph install` to set up an "
        "agent that starts it\n"
    )


def test_every_help_page_says_what_the_command_and_each_argument_is():
    pages = [build_parser()]
    for parser in pages:
        assert parser.description, parser.prog
        for action in parser._actions:
            if isinstance(action, argparse._SubParsersAction):
                pages += dict.fromkeys(action.choices.values())
            elif not isinstance(action, argparse._HelpAction | argparse._VersionAction):
                assert action.help is not None, (parser.prog, action.dest)
    shown = {parser.prog: parser.format_help() for parser in pages}
    assert "see selfgraph --help" in shown["selfgraph relation create"]
    assert "examples:" in shown["selfgraph"] and "examples:" in shown["selfgraph retrieve"]
    assert "else the one stored in the namespace" in shown["selfgraph schema"]
    assert "(default prompt)" in shown["selfgraph retrieve"] and "(default graph.html)" in shown["selfgraph view"]


def test_sync_help_shows_how_to_turn_extraction_off():
    assert (
        "sync notes --extraction off\n\n"
        "--extraction off, or SELFGRAPH_EXTRACTION=off, stores the text and extracts\nnothing"
    ) in _subcommands(build_parser()).choices["sync"].epilog


def test_cli_errors_name_the_command_typed_and_suggest_a_command(capsys, tmp_path):
    store = ["--store", "sqlite", "--uri", str(tmp_path / "g.sqlite")]
    assert main([*store, "insert", "text"]) == 2
    assert "command: selfgraph insert text\n" in capsys.readouterr().err
    assert main([*store, "--namespace", "upsert", "insert", "text"]) == 2
    assert "command: selfgraph insert text\n" in capsys.readouterr().err
    assert main([*store, "serch", "Ann"]) == 2
    assert capsys.readouterr().err.splitlines()[0].endswith("; did you mean 'search'?")
    assert main([*store, "retrieve", "Ann", "--context-format", "nope"]) == 2
    message = "--context-format got 'nope'; choose from prompt, compact, markdown, json"
    assert capsys.readouterr().err == cli_error("invalid_argument", message, "selfgraph retrieve", "context_format")


def test_cli_flag_aliases_units_read_only_query_and_json_diff(capsys, tmp_path):
    store = ["--store", "sqlite", "--uri", str(tmp_path / "g.sqlite"), "--output", "json"]
    assert main([*store, "entity", "create", "--name", "Ann", "--type", "Person"]) == 0
    assert main([*store, "entity", "create", "--name", "Bob", "--type", "Person"]) == 0
    assert main([*store, "relation", "create", "person:ann", "KNOWS", "person:bob"]) == 0
    capsys.readouterr()
    assert main([*store, "relation", "list", "--relation-type", "KNOWS"]) == 0
    assert len(json.loads(capsys.readouterr().out)["items"]) == 1
    assert main([*store, "search", "Ann", "Bob", "--limit", "1"]) == 0
    assert len(json.loads(capsys.readouterr().out)["hits"]) == 1
    assert main([*store, "path", "person:ann", "person:bob", "--depth", "1"]) == 0
    assert json.loads(capsys.readouterr().out)["found"] is True
    assert main([*store, "diff", "--since", "1d"]) == 0
    assert "entities_created" in json.loads(capsys.readouterr().out)
    assert main([*store, "query", "MATCH (n) DETACH DELETE n", "--read-only"]) == 2
    assert capsys.readouterr().err.startswith(
        "error[read_only_query]: query is read-only and refused DETACH; to write, run it without --read-only "
        "(or SELFGRAPH_READ_ONLY), and backtick-quote a name that is only an alias. "
    )
    assert main([*store, "query", "RETURN 'open", "--read-only"]) == 2
    assert capsys.readouterr().err.startswith(
        "error[read_only_query]: query is read-only and refuses a query that engines can read in different ways: close "
        "the string, backtick name, or block comment that has no end\n"
    )
    seconds = build_parser().parse_args(["sync", "d", "--watch", "--watch-interval", "1m"]).watch_interval
    assert (seconds, build_parser().parse_args(["sync", "d", "--watch-interval", "5"]).watch_interval) == (60, 5)


def test_cli_completion_scripts_complete_commands_and_flags(capsys, tmp_path):
    assert main(["completion", "bash"]) == 0
    script = tmp_path / "c.bash"
    script.write_text(capsys.readouterr().out)
    shell = (
        f"source {script}; for line in 'selfgraph ent' 'selfgraph entity create --na' 'selfgraph --store sqlite rel'"
        " 'selfgraph --namespace entity rel' 'selfgraph entity --namespace list cre' 'selfgraph install --remove --glo'"
        " 'selfgraph --namespace ent';"
        ' do read -ra COMP_WORDS <<<"$line"; COMP_CWORD=$((${#COMP_WORDS[@]}-1)); _selfgraph; echo "${COMPREPLY[*]}";'
        " done"
    )
    if os.name != "nt":
        done = subprocess.run(["bash", "-c", shell], capture_output=True, text=True, check=True)
        assert done.stdout.splitlines() == ["entity", "--name", "relation", "relation", "create", "--global", ""]
    assert main(["completion", "zsh"]) == 0
    assert capsys.readouterr().out.startswith("autoload -U +X bashcompinit && bashcompinit\n_selfgraph_words()")
    assert main(["completion", "fish"]) == 0
    assert "        case 'entity create'\n" in capsys.readouterr().out
    assert main(["completion", "tcsh"]) == 2
    message = "shell got 'tcsh'; choose from bash, zsh, fish"
    assert capsys.readouterr().err == cli_error("invalid_argument", message, "selfgraph completion", "shell")


def test_cli_and_a_sqlite_graph_load_no_bolt_driver(tmp_path):
    src = os.path.dirname(os.path.dirname(os.path.abspath(selfgraph.__file__)))
    code = (
        "import sys; from selfgraph.cli import main; "
        f"main(['--store', 'sqlite', '--uri', {str(tmp_path / 'g.sqlite')!r}, 'namespaces']); "
        "print('neo4j' in sys.modules)"
    )
    done = subprocess.run(
        [sys.executable, "-c", code], capture_output=True, text=True, env={**os.environ, "PYTHONPATH": src}
    )
    assert done.stdout.endswith("False\n"), done.stderr
