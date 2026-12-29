import importlib.util
import json
import re

import pytest
from helpers import extracting_llm, mcp_session, run

import selfgraph.mcp.server as srv
from selfgraph import SelfGraph, _install

needs_mcp = pytest.mark.skipif(importlib.util.find_spec("mcp") is None, reason="mcp is not installed")

SCHEMA = {"entities": [{"name": "Person"}, {"name": "Company"}], "relations": [{"type": "WORKS_AT"}]}
ROGUE = {"entities": [{"id": "weapon:x", "name": "X", "type": "Weapon"}]}
PEOPLE = [
    {"id": "person:ann", "name": "Ann", "type": "Person"},
    {"id": "company:acme", "name": "Acme", "type": "Company"},
]
WORKS_AT = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}
SIGNED = {"by": "security-team", "at": "2024-01-01T00:00:00Z"}
CERTIFIED = {"entities": PEOPLE, "relations": [{**WORKS_AT, "certifications": [SIGNED]}]}
REPLACE = {"text": "x", "source_id": "doc2", "replace_source": True, "facts": {"entities": []}}
NEEDS = ", so it needs the {} tool profile or larger; this server serves the {} profile"


def _call(server, name, args):
    """Call a tool and return whether it failed and its structured content.

    @param server (Any): the MCP server.
    @param name (str): the tool name.
    @param args (dict): the arguments.
    @return (tuple[bool, dict]): the error flag and the structured content.
    """
    result = run(server.call_tool(name, args))
    return result.is_error, result.structured_content


def _destructive(server):
    """The destructiveHint of each served write tool.

    @param server (Any): the MCP server.
    @return (dict[str, bool]): the hint by tool name.
    """
    return {t.name: t.annotations.model_dump(by_alias=True)["destructiveHint"] for t in run(server.list_tools())}


@needs_mcp
def test_core_profile_refuses_arguments_that_loosen_the_server_policy():
    refused = [
        (
            "insert_facts",
            {"facts": ROGUE, "schema_mode": "off"},
            "schema_mode",
            "schema_mode 'off' is looser than the server's 'strict'",
        ),
        (
            "insert_facts",
            {"facts": ROGUE, "schema": {"entities": [{"name": "Weapon"}]}},
            "schema",
            "schema would replace the server's schema",
        ),
        (
            "insert_facts",
            {"facts": CERTIFIED, "event_time": "garbage"},
            "facts",
            "facts.relations[0] lists certifications",
        ),
        (
            "insert_text",
            {"text": "Ann works at Acme.", "facts": CERTIFIED},
            "facts",
            "facts.relations[0] lists certifications",
        ),
        ("insert_text", REPLACE, "replace_source", "replace_source can retire facts other writers stated"),
        (
            "insert_facts",
            {"facts": {"entities": []}, "source_id": "doc2", "replace_source": True},
            "replace_source",
            "replace_source can retire facts other writers stated",
        ),
    ]
    try:
        with mcp_session(prefix="policy", tools=None, schema=SCHEMA, schema_mode="strict"):
            server = srv.build_server()
            for name, args, field, reason in refused:
                needed = "write" if field == "replace_source" else "admin"
                is_error, body = _call(server, name, args)
                assert is_error and (body["code"], body["field"]) == ("profile_required", field)
                assert body["error"] == reason + NEEDS.format(needed, "core")
            assert _call(server, "insert_facts", {"facts": {"entities": PEOPLE}, "schema_mode": "strict"})[0] is False
            graph = run(srv._graph_handle())
            assert run(graph.entities.get("weapon:x")) is None and run(graph.relations.list()).items == []
            assert _destructive(server)["insert_text"] is False
            assert _destructive(server)["insert_facts"] is False
    finally:
        run(srv.configure())


@needs_mcp
def test_larger_profiles_allow_what_they_cover_and_future_certifications_fail():
    try:
        with mcp_session(prefix="policy", tools="write", schema=SCHEMA, schema_mode="strict"):
            server = srv.build_server()
            assert _destructive(server)["insert_text"] is True
            assert _destructive(server)["insert_facts"] is True
            assert _call(server, "insert_text", REPLACE)[0] is False
            replace = {"facts": {"entities": PEOPLE}, "source_id": "doc3", "replace_source": True}
            assert _call(server, "insert_facts", replace)[0] is False
            is_error, body = _call(server, "insert_facts", {"facts": CERTIFIED})
            assert is_error and body["error"] == "facts.relations[0] lists certifications" + NEEDS.format(
                "admin", "write"
            )
        with mcp_session(prefix="policy", tools="admin", schema=SCHEMA, schema_mode="strict"):
            server = srv.build_server()
            assert _call(server, "insert_facts", {"facts": ROGUE, "schema_mode": "off"})[0] is False
            assert _call(server, "insert_facts", {"facts": CERTIFIED})[0] is False
            future = {
                **CERTIFIED,
                "relations": [{**WORKS_AT, "certifications": [{**SIGNED, "at": "2999-01-01T00:00:00Z"}]}],
            }
            is_error, body = _call(server, "insert_facts", {"facts": future})
            assert is_error and body["code"] == "invalid_argument"
            assert "certification at must not be in the future" in body["error"]
    finally:
        run(srv.configure())


@needs_mcp
def test_install_memory_names_only_tools_and_arguments_the_installed_server_serves(tmp_path):
    every = {fn.__name__ for fn in srv.TOOLS}
    calls = {"insert_text": {"text": "Ann prefers MySQL.", "source_id": "note:db", "facts": {"entities": []}}}
    for tools, read_only in [(None, False), ("write", False), ("admin", False), (None, True), ("write", True)]:
        changes = _install.plan_install(
            ["codex"],
            user=False,
            remove=False,
            command="selfgraph",
            args=["mcp"],
            settings={},
            cwd=tmp_path,
            home=tmp_path,
            tools=tools,
            read_only=read_only,
        )
        memory = next(c.text for c in changes if c.shown == "AGENTS.md")
        assert ("`replace_source: true`" in memory) == (tools is not None and not read_only), memory
        try:
            with mcp_session(prefix="memory", tools=tools or "core", read_only=read_only):
                server = srv.build_server()
                served = {tool.name: tool for tool in run(server.list_tools())}
                for bullet in memory.split("\n- "):
                    named = re.findall(r"`([^`]+)`", bullet)
                    tools_named = [name for name in named if name in every]
                    assert set(tools_named) <= set(served), (tools, read_only, bullet)
                    for arg, value in (name.split(": ", 1) for name in named if re.fullmatch(r"\w+: .+", name)):
                        tool = tools_named[0]
                        assert arg in served[tool].input_schema["properties"], bullet
                        is_error, body = _call(server, tool, {**calls[tool], arg: json.loads(value)})
                        assert not is_error, (tools, bullet, body)
        finally:
            run(srv.configure())


@needs_mcp
def test_core_profile_refuses_contradiction_arguments_that_retire_other_writers_relations():
    capped = {"relations": [{"type": "WORKS_AT", "from": {"max_count": 1}}]}
    acme = {"entities": PEOPLE, "relations": [WORKS_AT]}
    globex = {
        "entities": [{"id": "company:globex", "name": "Globex", "type": "Company"}],
        "relations": [{**WORKS_AT, "to_entity": "company:globex"}],
    }
    stronger = "contradiction 'supersede' is stronger than the server's 'warn' and can retire relations other writers"
    enforced = "schema sets a max_count that contradiction '{}' enforces by retiring relations other writers stated"
    try:
        with mcp_session(prefix="policy", tools=None):
            server = srv.build_server()
            assert _call(server, "insert_facts", {"facts": acme})[0] is False
            for args, field, reason in [
                ({"contradiction": "supersede", "schema": capped}, "contradiction", stronger + " stated"),
                ({"contradiction": "llm"}, "contradiction", stronger.replace("supersede", "llm") + " stated"),
            ]:
                is_error, body = _call(server, "insert_facts", {"facts": globex, **args})
                assert is_error and (body["code"], body["field"]) == ("profile_required", field)
                assert body["error"] == reason + NEEDS.format("write", "core")
            assert (
                _call(server, "insert_facts", {"facts": globex, "contradiction": "off", "schema": capped})[0] is False
            )
            graph = run(srv._graph_handle())
            assert all(r.invalidated_at is None for r in run(graph.relations.list(include_invalidated=True)).items)
        with mcp_session(prefix="policy", tools=None, contradiction="supersede"):
            server = srv.build_server()
            assert _call(server, "insert_facts", {"facts": acme, "contradiction": "supersede"})[0] is False
            is_error, body = _call(server, "insert_text", {"text": "x", "facts": globex, "schema": capped})
            assert is_error and (body["code"], body["field"]) == ("profile_required", "schema")
            assert body["error"] == enforced.format("supersede") + NEEDS.format("write", "core")
            assert _call(server, "insert_facts", {"facts": globex, "schema": SCHEMA})[0] is False
        with mcp_session(prefix="policy", tools="write"):
            server = srv.build_server()
            assert _call(server, "insert_facts", {"facts": acme})[0] is False
            assert (
                _call(server, "insert_facts", {"facts": globex, "contradiction": "supersede", "schema": capped})[0]
                is False
            )
            graph = run(srv._graph_handle())
            retired = [
                r.to_entity for r in run(graph.relations.list(include_invalidated=True)).items if r.invalidated_at
            ]
            assert retired == ["company:acme"]
    finally:
        run(srv.configure())


@needs_mcp
def test_core_profile_does_not_retire_facts_by_finishing_an_incomplete_version():
    text = "Ann works at Acme."
    left = ("thing:ann", "WORKS_AT", "thing:acme")
    args = {"text": text, "source_id": "doc", "facts": {"entities": [{"type": "Person", "name": "Bo"}]}}
    try:
        for tools, switch, kept in (("core", False, [left]), ("core", True, [left]), ("write", False, [])):
            llm = extracting_llm([("Person", "Ann"), ("Company", "Acme")], [("Ann", "WORKS_AT", "Acme")])
            entities, llm.responses["_EntitiesOut"] = llm.responses["_EntitiesOut"], RuntimeError("entities pass down")
            with mcp_session(prefix="policy", tools=tools):
                server = srv.build_server()
                graph = run(srv._graph_handle())
                writer = SelfGraph(graph.store, namespace=graph.namespace, llm=llm, extraction="llm")
                run(writer.insert.text(text, source_id="doc"))
                if switch:
                    for namespace in (f"{graph.namespace}-other", graph.namespace):
                        assert _call(server, "use_namespace", {"namespace": namespace})[0] is False
                for _ in range(2):
                    assert _call(server, "insert_text", args)[0] is False
                    found = run(writer.relations.list()).items
                    assert [(r.from_entity, r.type, r.to_entity) for r in found] == kept
                assert run(writer.entities.get("person:bo")) is not None
                if tools == "write":
                    continue
                llm.responses["_EntitiesOut"] = entities
                run(writer.insert.text(text, source_id="doc"))
                found = run(writer.relations.list()).items
                assert [(r.from_entity, r.type, r.to_entity) for r in found] == [
                    ("person:ann", "WORKS_AT", "company:acme")
                ]
    finally:
        run(srv.configure())


@needs_mcp
def test_core_profile_finishes_an_incomplete_version_when_it_restates_every_fact():
    text = "Bo knows Cy."
    facts = {
        "entities": [{"type": "Person", "name": "X"}, {"type": "Person", "name": "Y"}],
        "relations": [
            {"from_entity": "thing:bo", "type": "KNOWS", "to_entity": "thing:cy"},
            {"from_entity": "person:x", "type": "KNOWS", "to_entity": "person:y"},
        ],
    }
    left, added = ("thing:bo", "KNOWS", "thing:cy"), ("person:x", "KNOWS", "person:y")
    partial = {**facts, "relations": facts["relations"][1:]}
    llm = extracting_llm([("Thing", "Bo"), ("Thing", "Cy")], [("Bo", "KNOWS", "Cy")])
    entities, llm.responses["_EntitiesOut"] = llm.responses["_EntitiesOut"], RuntimeError("entities pass down")
    try:
        with mcp_session(prefix="policy", tools="core"):
            server = srv.build_server()
            graph = run(srv._graph_handle())
            writer = SelfGraph(graph.store, namespace=graph.namespace, llm=llm, extraction="llm")
            run(writer.insert.text(text, source_id="doc"))
            for given in (partial, facts):
                assert _call(server, "insert_text", {"text": text, "source_id": "doc", "facts": given})[0] is False
                found = run(writer.relations.list()).items
                assert [(r.from_entity, r.type, r.to_entity) for r in found] == [added, left]
            llm.responses["_EntitiesOut"] = entities
            run(writer.insert.text(text, source_id="doc"))
            found = run(writer.relations.list()).items
            assert [(r.from_entity, r.type, r.to_entity) for r in found] == [added, left]
    finally:
        run(srv.configure())


@needs_mcp
def test_core_profile_does_not_change_a_stored_decision():
    decision = {"id": "decision:db", "title": "Pick a database"}
    first = {**decision, "status": "active", "outcome_entity": "company:acme"}
    change = {**decision, "status": "reversed", "outcome_entity": "person:ann", "summary": "Cheaper"}
    try:
        for tools, switch in (("core", False), ("core", True), ("write", False)):
            with mcp_session(prefix="policy", tools=tools):
                server = srv.build_server()
                graph = run(srv._graph_handle())
                writer = SelfGraph(graph.store, namespace=graph.namespace)
                run(writer.insert.facts({"entities": PEOPLE, "decisions": [first]}))
                if switch:
                    for namespace in (f"{graph.namespace}-other", graph.namespace):
                        assert _call(server, "use_namespace", {"namespace": namespace})[0] is False
                failed, out = _call(server, "insert_facts", {"facts": {"decisions": [change, change]}})
                stored = run(writer.decisions.get("decision:db"))
                assert (failed, stored.summary) == (False, "Cheaper")
                if tools == "write":
                    assert (stored.status, stored.outcome_entity, out.get("warnings", [])) == (
                        "reversed",
                        "person:ann",
                        [],
                    )
                    continue
                assert (stored.status, stored.outcome_entity) == ("active", "company:acme")
                assert [(w["code"], w["message"]) for w in out["warnings"]] == [
                    (
                        "stored_kept",
                        "decision decision:db keeps its stored outcome_entity, status, because the core tool profile "
                        "cannot change a stored decision",
                    )
                ] * 2
    finally:
        run(srv.configure())
