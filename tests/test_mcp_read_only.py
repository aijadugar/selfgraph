import importlib.util
import logging

import pytest
from helpers import mcp_session, run, unique_ns

import selfgraph.mcp.server as srv
from selfgraph.cli import build_parser, main
from selfgraph.errors import ValidationError
from selfgraph.runtime import GraphSettings, check_settings, settings_from_env

needs_mcp = pytest.mark.skipif(importlib.util.find_spec("mcp") is None, reason="mcp is not installed")
READ_ONLY_REFUSAL = "tool {!r} is not served: this server is read-only; restart it without --read-only (or SELFGRAPH_READ_ONLY) to write"
PINNED_REFUSAL = (
    "tool {!r} is not served: this server is pinned to its namespace; restart it with --no-pin-namespace "
    "(or SELFGRAPH_PIN_NAMESPACE=0) to switch"
)
READ_ONLY_PROFILE_REFUSAL = (
    "tool {!r} is not served: this server is read-only; restart it without --read-only (or SELFGRAPH_READ_ONLY) "
    "and with --tools {} (or SELFGRAPH_TOOLS={}) to write"
)
REFUSED = ("tool_not_served", "read_only")


def test_read_only_setting_takes_booleans_and_truthy_words(monkeypatch):
    for value, expected in ((None, False), (True, True), (False, False), ("", False), (" Yes ", True), ("ON", True)):
        assert check_settings(GraphSettings(read_only=value)).read_only is expected
    for word in ("1", "true", "0", "false", "no", "off"):
        assert check_settings(GraphSettings(read_only=word)).read_only is (word in ("1", "true"))
    monkeypatch.setenv("SELFGRAPH_READ_ONLY", "1")
    assert check_settings(settings_from_env()).read_only is True
    for bad in ("maybe", "2", 1):
        with pytest.raises(ValidationError) as exc:
            check_settings(GraphSettings(read_only=bad))
        assert (exc.value.code, exc.value.field) == ("invalid_setting", "read_only")
        assert str(exc.value) == f"read_only must be true or false (1, true, yes, on, 0, false, no, off), got {bad!r}"


def test_cli_read_only_flag_and_bad_variable(capsys, monkeypatch):
    seen = []
    monkeypatch.setattr(srv, "run_stdio", seen.append)
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp", "--read-only"]) == 0
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp"]) == 0
    assert [s.read_only for s in seen] == [True, False]
    monkeypatch.setenv("SELFGRAPH_READ_ONLY", "1")
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp", "--no-read-only"]) == 0
    assert seen[-1].read_only is False and build_parser().parse_args(["studio", "--no-read-only"]).read_only is False
    monkeypatch.setenv("SELFGRAPH_READ_ONLY", "maybe")
    for command in ("version", "mcp"):
        assert main(["--store", "kuzu", "--uri", "x.kuzu", command]) == 2
        assert "error[invalid_setting]: read_only must be true or false" in capsys.readouterr().err


@needs_mcp
def test_read_only_server_lists_only_reads_and_refuses_writes():
    with mcp_session(prefix="ro"):
        assert len(run(srv.build_server().list_tools())) == 69
        assert not run(srv.build_server().call_tool("check_readiness", {})).is_error
        assert srv.build_server().instructions == srv.INSTRUCTIONS
    try:
        with mcp_session(prefix="ro", read_only="true"):
            server = srv.build_server()
            listed = run(server.list_tools())
            names = {t.name for t in listed}
            assert len(names) == 32 and {"list_namespaces", "retrieve", "check_citations"} <= names
            assert not names & {
                "insert_facts",
                "create_entity",
                "maintenance_decay",
                "certify_relation",
                "sync_folder",
                "maintenance_rename_type",
                "maintenance_migrate_attributes",
            }
            assert all(
                t.annotations.model_dump(by_alias=True)["readOnlyHint"] or t.name == "use_namespace" for t in listed
            )
            assert server.instructions == srv.READ_ONLY_INSTRUCTIONS != srv.INSTRUCTIONS
            assert "check_answerable" in server.instructions and "read-only" in server.instructions
            assert "insert_text" in srv.INSTRUCTIONS and "insert_text" not in server.instructions
            for name in ("insert_facts", "delete_entity", "maintenance_prune"):
                result = run(server.call_tool(name, {}))
                assert result.is_error
                body = result.structured_content
                assert (body["error"], body["code"], body["field"]) == (READ_ONLY_REFUSAL.format(name), *REFUSED)
            assert run(server.call_tool("check_readiness", {})).structured_content["reachable"] is True
    finally:
        run(srv.configure())


@needs_mcp
@pytest.mark.parametrize("store", ["sqlite", "kuzu"])
def test_read_only_server_refuses_a_missing_store_and_creates_nothing(tmp_path, store):
    path = str(tmp_path / f"typo.{store}")
    try:
        run(srv.configure(GraphSettings(store=store, uri=path, read_only=True)))
        result = run(srv.build_server().call_tool("check_readiness", {}))
        assert result.is_error
        assert result.structured_content["code"] == "database_not_found"
        assert result.structured_content["field"] == "uri"
        assert result.structured_content["error"] == (
            f"no store exists at {path!r}; read-only mode opens an existing store and never creates one"
        )
        assert result.structured_content["hint"].startswith("The database named in the connection settings")
        assert not (tmp_path / f"typo.{store}").exists()
    finally:
        run(srv.configure())


CORE = [
    "check_answerable",
    "check_citations",
    "check_readiness",
    "find_entities",
    "find_path",
    "graph_diff",
    "insert_facts",
    "insert_text",
    "list_namespaces",
    "neighbors",
    "retrieve",
    "search",
    "use_namespace",
]
TOOLS_MESSAGE = "tools must be one of core, write, admin, all, got"


def _names(read_only, tools):
    """The names of the tools a server serves, in TOOLS order.

    @param read_only (bool): whether the server is read-only.
    @param tools (str): the tool profile.
    @return (list[str]): the names.
    """
    return [fn.__name__ for fn in srv._served_tools(read_only, tools)]


def test_tools_setting_parses_profiles_and_rejects_others(monkeypatch):
    for value, expected in ((None, "core"), ("", "core"), (" ALL ", "all"), ("write", "write")):
        assert check_settings(GraphSettings(tools=value)).tools == expected
    monkeypatch.setenv("SELFGRAPH_TOOLS", "admin")
    assert check_settings(settings_from_env()).tools == "admin"
    for bad in ("everything", 1):
        with pytest.raises(ValidationError) as exc:
            check_settings(GraphSettings(tools=bad))
        assert (exc.value.code, exc.value.field) == ("invalid_setting", "tools")
        assert str(exc.value) == f"{TOOLS_MESSAGE} {bad!r}"


def test_tool_profiles_nest_and_keep_the_aliases_for_all():
    assert sorted(_names(False, "core")) == CORE
    assert sorted(_names(True, "core")) == [n for n in CORE if not n.startswith("insert_")]
    assert _names(False, "all") == [fn.__name__ for fn in srv.TOOLS]
    for smaller, larger in (("core", "write"), ("write", "admin"), ("admin", "all")):
        assert set(_names(False, smaller)) < set(_names(False, larger))
    assert "create_entity" in _names(False, "write") and "maintenance_prune" not in _names(False, "write")
    assert "retype_entity" in _names(False, "write") and "retype_entity" not in _names(False, "core")
    assert {"maintenance_prune", "run_cypher", "certify_relation"} <= set(_names(False, "admin"))
    assert not {"upsert_text", "upsert_facts"} & set(_names(False, "admin"))


def test_cli_tools_flag_and_bad_variable(capsys, monkeypatch):
    seen = []
    monkeypatch.setattr(srv, "run_stdio", seen.append)
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp", "--tools", "Write"]) == 0
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp"]) == 0
    assert [s.tools for s in seen] == ["write", "core"]
    monkeypatch.setenv("SELFGRAPH_TOOLS", "every")
    for command in ("version", "mcp"):
        assert main(["--store", "kuzu", "--uri", "x.kuzu", command]) == 2
        assert f"error[invalid_setting]: {TOOLS_MESSAGE} 'every'" in capsys.readouterr().err


@needs_mcp
def test_default_server_lists_the_core_tools_and_refuses_the_rest():
    try:
        with mcp_session(prefix="tools", tools=None):
            server = srv.build_server()
            assert sorted(t.name for t in run(server.list_tools())) == CORE
            result = run(server.call_tool("upsert_facts", {}))
            assert result.is_error and result.structured_content["error"] == (
                "unknown tool 'upsert_facts'; call insert_facts, which does the same"
            )
    finally:
        run(srv.configure())


def test_descriptions_name_only_served_tools_and_unknown_tools_name_the_profile():
    every = {fn.__name__ for fn in srv.TOOLS}
    for profile in ("core", "write", "admin", "all"):
        served = srv._served_tools(False, profile)
        names = {fn.__name__ for fn in served}
        assert [(fn.__name__, w) for fn in served for w in sorted(every - names) if w in fn.__doc__] == []
    profile_message = "unknown tool {!r}; the {} profile serves it: pass --tools {} (or SELFGRAPH_TOOLS={})"
    for name, tools, profile in (("get_entity", "core", "write"), ("run_cypher", "write", "admin")):
        err = srv._unknown_tool(name, False, tools, False)
        assert (str(err), err.code, err.field) == (
            profile_message.format(name, profile, profile, profile),
            "invalid_argument",
            "tools",
        )
    assert str(srv._unknown_tool("upsert_text", False, "admin", False)) == (
        "unknown tool 'upsert_text'; call insert_text, which does the same"
    )
    for name, read_only, pinned, message, code, field in (
        ("insert_text", True, True, READ_ONLY_REFUSAL, *REFUSED),
        ("create_entity", True, False, READ_ONLY_PROFILE_REFUSAL.replace("{}", "write"), *REFUSED),
        ("create_entity", True, True, READ_ONLY_PROFILE_REFUSAL.replace("{}", "write"), *REFUSED),
        ("maintenance_prune", True, True, READ_ONLY_PROFILE_REFUSAL.replace("{}", "admin"), *REFUSED),
        ("upsert_facts", True, False, READ_ONLY_REFUSAL, *REFUSED),
        ("use_namespace", True, True, PINNED_REFUSAL, "tool_not_served", "pin_namespace"),
        ("use_namespace", False, True, PINNED_REFUSAL, "tool_not_served", "pin_namespace"),
        (
            "run_cypher",
            False,
            True,
            "tool {!r} is not served: this server is pinned to its namespace; restart it with --no-pin-namespace "
            "(or SELFGRAPH_PIN_NAMESPACE=0) and with --tools admin (or SELFGRAPH_TOOLS=admin) to switch",
            "tool_not_served",
            "pin_namespace",
        ),
        ("nope", True, True, "unknown tool {!r}", "invalid_argument", None),
        ("retreive", True, True, "unknown tool {!r}; did you mean 'retrieve'?", "invalid_argument", None),
        ("insert_txt", True, True, "unknown tool {!r}", "invalid_argument", None),
    ):
        err = srv._unknown_tool(name, read_only, "core", pinned)
        assert (str(err), err.code, err.field) == (message.format(name), code, field)


PIN_MESSAGE = "pin_namespace must be true or false (1, true, yes, on, 0, false, no, off), got"


def test_pin_namespace_follows_read_only_unless_set(capsys, monkeypatch):
    for read_only, pin, expected in (
        (None, None, False),
        ("1", None, True),
        ("1", "", True),
        ("1", " \t", True),
        ("1", "off", False),
    ):
        settings = check_settings(GraphSettings(read_only=read_only, pin_namespace=pin))
        assert settings.pin_namespace is expected
    assert check_settings(GraphSettings(pin_namespace=" Yes ")).pin_namespace is True
    with pytest.raises(ValidationError) as exc:
        check_settings(GraphSettings(pin_namespace="maybe"))
    assert (exc.value.code, exc.value.field, str(exc.value)) == (
        "invalid_setting",
        "pin_namespace",
        f"{PIN_MESSAGE} 'maybe'",
    )
    seen = []
    monkeypatch.setattr(srv, "run_stdio", seen.append)
    for flags in (["--read-only"], ["--read-only", "--no-pin-namespace"], ["--pin-namespace"], []):
        assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp", *flags]) == 0
    assert [s.pin_namespace for s in seen] == [True, False, True, False]
    monkeypatch.setenv("SELFGRAPH_PIN_NAMESPACE", "maybe")
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp"]) == 2
    assert f"error[invalid_setting]: {PIN_MESSAGE} 'maybe'" in capsys.readouterr().err


@needs_mcp
def test_pinned_server_hides_the_other_namespaces_and_their_escapes():
    pub, secret = unique_ns("pub"), unique_ns("secret")
    for namespace, name in ((pub, "Ann"), (secret, "Boss")):
        facts = {"entities": [{"name": name, "type": "Person"}]}
        with mcp_session(namespace=namespace) as server:
            assert not run(server.build_server().call_tool("insert_facts", {"facts": facts})).is_error
    try:
        with mcp_session(namespace=pub, read_only="true", tools="admin") as server:
            built = server.build_server()
            names = {t.name for t in run(built.list_tools())}
            assert "list_namespaces" in names and not names & {"use_namespace", "run_cypher"}
            listed = run(built.call_tool("list_namespaces", {})).structured_content
            assert listed["active"] == pub and [n["namespace"] for n in listed["namespaces"]] == [pub]
            for name, args in (("use_namespace", {"namespace": secret}), ("run_cypher", {"query": "RETURN 1"})):
                body = run(built.call_tool(name, args)).structured_content
                assert (body["error"], body["code"], body["field"]) == (
                    PINNED_REFUSAL.format(name),
                    "tool_not_served",
                    "pin_namespace",
                )
        with mcp_session(namespace=pub, read_only="true", pin_namespace="off", tools="admin") as server:
            built = server.build_server()
            assert {"use_namespace", "run_cypher"} <= {t.name for t in run(built.list_tools())}
            listed = run(built.call_tool("list_namespaces", {})).structured_content
            assert {pub, secret} <= {n["namespace"] for n in listed["namespaces"]}
    finally:
        run(srv.configure())


@needs_mcp
def test_pinned_server_does_not_name_similar_namespaces():
    held = unique_ns("Proj-A")
    empty = held.lower().replace("-", "_")
    try:
        with mcp_session(namespace=held) as server:
            facts = {"entities": [{"name": "Ann", "type": "Person"}]}
            assert not run(server.build_server().call_tool("insert_facts", {"facts": facts})).is_error
        for over, named in (
            ({"pin_namespace": "on"}, False),
            ({"read_only": "true"}, False),
            ({"read_only": "true", "pin_namespace": "off"}, True),
        ):
            with mcp_session(namespace=empty, **over) as server:
                built = server.build_server()
                ready = run(built.call_tool("check_readiness", {})).structured_content
                assert ready.get("lint", []) == (
                    [{"code": "similar_namespace", "severity": "warning", "count": 1, "sample": [held]}]
                    if named
                    else []
                )
                found = run(built.call_tool("retrieve", {"query": "Ann"})).structured_content
                assert (found["reason"], found.get("similar")) == ("empty_graph", [held] if named else None)
    finally:
        run(srv.configure())


@needs_mcp
def test_build_server_leaves_the_root_logger_alone(monkeypatch):
    root = logging.getLogger()
    monkeypatch.setattr(root, "handlers", [])
    monkeypatch.setattr(root, "level", logging.ERROR)
    srv.build_server()
    assert (root.handlers, root.level) == ([], logging.ERROR)
