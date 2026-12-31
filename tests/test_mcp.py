import asyncio
import importlib.util
import json
import logging
import os
import re
import select
import subprocess
import sys
from unittest.mock import AsyncMock

import pytest
from helpers import (
    AB_FACTS,
    FULL_CYPHER,
    KUZU,
    RAW_CYPHER,
    RUNS_CYPHER,
    EmbeddedStore,
    error_links,
    fresh_graph,
    mcp_session,
    preference_update_recorder,
    run,
    store_settings,
    unique_ns,
)

import selfgraph
import selfgraph.mcp.server as srv
from selfgraph import neighbors_mermaid
from selfgraph.errors import HINTS, WARNING_HINTS, ValidationError, mcp_warning_hints
from selfgraph.models import CypherResult, DecisionTraceInput, EntityInput, PreferenceInput, RelationInput
from selfgraph.runtime import check_settings

_HAS_MCP = importlib.util.find_spec("mcp") is not None
needs_mcp = pytest.mark.skipif(not _HAS_MCP, reason="mcp is not installed")
TOOL_NAMES = [fn.__name__ for fn in srv.TOOLS]


def tool_failure(server, tool, args):
    """Call a tool that must fail and return its structured error, checking the JSON text matches it.

    @param server (Any): the MCP server.
    @param tool (str): the tool name.
    @param args (dict): the arguments.
    @return (dict): the structured error.
    """
    result = run(server.call_tool(tool, args))
    assert result.is_error
    assert json.loads(result.content[0].text) == result.structured_content
    return result.structured_content


@pytest.fixture
def server():
    with mcp_session():
        yield srv.build_server()


def test_namespace_tools_list_switch_and_scope_every_tool():
    with mcp_session(prefix="ns-first"):
        first = run(srv.list_namespaces())["active"]
        second = unique_ns("ns-second")
        run(srv.insert_facts(AB_FACTS))
        store = srv._state.graph.store
        switched = run(srv.use_namespace(second))
        assert switched == {"namespace": second, "previous": first, "entities": 0, "relations": 0, "empty": True}
        assert srv._state.graph.store is store
        assert run(srv.list_entities())["items"] == []
        assert run(srv.get_relation("relation:ab")) is None
        run(srv.create_entity("Solo", "Person"))
        assert run(srv.check_readiness())["namespace"] == second
        listed = run(srv.list_namespaces())
        assert listed["active"] == second
        counts = {n["namespace"]: (n["entities"], n["relations"]) for n in listed["namespaces"]}
        assert (counts[first], counts[second]) == ((2, 1), (1, 0))
        run(srv.close())
        with pytest.raises(selfgraph.StoreError) as err:
            run(selfgraph.SelfGraph(store=store, namespace=first).entities.list())
        assert err.value.code == "store_closed"
        assert [e["id"] for e in run(srv.list_entities())["items"]] == ["person:solo"]
        back = run(srv.use_namespace(first))
        assert back == {"namespace": first, "previous": second, "entities": 2, "relations": 1, "empty": False}
        assert sorted(e["id"] for e in run(srv.list_entities())["items"]) == ["t:a", "t:b"]
        for bad, message in ((" x", "cannot start or end with whitespace"), ("", "cannot be empty")):
            with pytest.raises(ValidationError, match=f"^namespace {message}$"):
                run(srv.use_namespace(bad))
        assert run(srv.list_namespaces())["active"] == first


@needs_mcp
def test_the_extraction_tier_is_known_before_the_first_write(server):
    ready = run(server.call_tool("check_readiness", {})).structured_content
    assert (ready["ready"], ready["tiers"]["extraction"] in ("regex", "spacy")) == (False, True)
    [tool] = [t for t in run(server.list_tools()) if t.name == "check_readiness"]
    assert "tiers.extraction is not llm" in tool.description
    told = (
        "Before the first insert_text, read tiers.extraction from check_readiness; when it is not llm, pass facts on "
        "every insert_text."
    )
    assert server.instructions.endswith(told)
    assert "insert_text" not in srv.READ_ONLY_INSTRUCTIONS


def test_use_namespace_leaves_the_namespace_of_the_worktree(tmp_path, monkeypatch):
    (tmp_path / "repo/.git").mkdir(parents=True)
    monkeypatch.chdir(tmp_path / "repo")
    with mcp_session(namespace_from="worktree"):
        start = run(srv.list_namespaces())["active"]
        assert ":worktree:repo-" in start
        other = unique_ns("ns-other")
        assert run(srv.use_namespace(other))["previous"] == start
        run(srv.close())
        assert run(srv.list_namespaces())["active"] == other


def test_an_empty_namespace_names_one_that_differs_only_by_case_or_separators():
    with mcp_session(prefix="Proj-A"):
        held = run(srv.list_namespaces())["active"]
        run(srv.insert_facts(AB_FACTS))
        other = held.lower().replace("-", "_")
        switched = run(srv.use_namespace(other))
        assert switched == {
            "namespace": other,
            "previous": held,
            "entities": 0,
            "relations": 0,
            "empty": True,
            "similar": [held],
        }
        assert run(srv.check_readiness())["lint"] == [
            {"code": "similar_namespace", "severity": "warning", "count": 1, "sample": [held]}
        ]
        empty = run(srv.retrieve("A"))
        assert (empty["reason"], empty["similar"]) == ("empty_graph", [held])
        assert "similar" not in run(srv.use_namespace(held))
        assert "similar_namespace" not in [issue["code"] for issue in run(srv.check_readiness())["lint"]]
        assert "similar" not in run(srv.retrieve("nobody"))


@needs_mcp
def test_namespace_tools_through_the_server(server):
    assert (
        tool_failure(server, "use_namespace", {"namespace": 5})["error"]
        == "invalid arguments: namespace: expected string"
    )
    assert tool_failure(server, "use_namespace", {"namespace": " x"})["code"] == "invalid_argument"
    target = unique_ns("ns-server")
    result = run(server.call_tool("use_namespace", {"namespace": target}))
    assert result.structured_content["empty"] is True
    assert run(server.call_tool("list_namespaces", {})).structured_content["active"] == target


@needs_mcp
def test_strict_server_without_a_schema_starts_and_fails_the_first_tool_call():
    check_settings(store_settings(schema_mode="strict"))
    with mcp_session(prefix="strict", schema_mode="strict"):
        failure = tool_failure(srv.build_server(), "list_entities", {})
    assert (failure["error"], failure["code"]) == ("schema_mode 'strict' needs a schema", "schema_required")


def test_tools_build_and_read_graph():
    with mcp_session(namespace="default"):
        run(srv.create_entity("HydraDB", "Company", id="company:hydradb"))
        assert run(srv.get_entity("company:hydradb"))["name"] == "HydraDB"

        listed = run(srv.list_entities(type="Company"))
        assert [e["id"] for e in listed["items"]] == ["company:hydradb"]

        if RAW_CYPHER:
            rows = run(srv.run_cypher("MATCH (e:Entity {id:'company:hydradb', ns:'default'}) RETURN e.id AS id"))
            assert {"id": "company:hydradb"} in rows["rows"]


def test_concurrent_first_calls_open_one_graph(monkeypatch):
    opened = []
    real = srv.build_graph

    def counting(settings):
        graph = real(settings)
        opened.append(graph)
        return graph

    monkeypatch.setattr(srv, "build_graph", counting)

    async def first_calls():
        return await asyncio.gather(*(srv.check_readiness() for _ in range(5)))

    with mcp_session():
        results = run(first_calls())
    assert len(opened) == 1
    assert all(result["reachable"] for result in results)


class _SlowGraph:
    def __init__(self):
        self.started = asyncio.Event()
        self.release = asyncio.Event()
        self.closed = 0
        self.store = None

    async def initialize(self):
        self.started.set()
        await self.release.wait()

    async def close(self):
        self.closed += 1


@pytest.fixture
def slow_graph(monkeypatch):
    graph = _SlowGraph()
    monkeypatch.setattr(srv, "build_graph", lambda settings: graph)
    run(srv.configure(srv.GraphSettings(store="kuzu")))
    yield graph
    run(srv.close())


def test_close_while_opening_closes_the_graph(slow_graph):
    async def scenario():
        first = asyncio.ensure_future(srv._graph_handle())
        await slow_graph.started.wait()
        await srv.close()
        with pytest.raises(asyncio.CancelledError):
            await first

    run(scenario())
    assert slow_graph.closed == 1
    assert srv._state.graph is None


def test_configure_while_opening_closes_the_graph(slow_graph):
    async def scenario():
        first = asyncio.ensure_future(srv._graph_handle())
        await slow_graph.started.wait()
        await srv.configure(srv.GraphSettings(store="kuzu"))
        with pytest.raises(asyncio.CancelledError):
            await first

    run(scenario())
    assert slow_graph.closed == 1


def test_cancelled_first_caller_keeps_the_open_for_the_next_call(slow_graph):
    async def scenario():
        first = asyncio.ensure_future(srv._graph_handle())
        await slow_graph.started.wait()
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        slow_graph.release.set()
        return await srv._graph_handle()

    assert run(scenario()) is slow_graph
    run(srv.close())
    assert slow_graph.closed == 1


BYPASSES = [
    "MATCH (n) WITH n LIMIT 1 INSERT (m:X) RETURN 1",
    "WITH 1 AS x insert (m:X) RETURN 1",
    "WITH 1 AS x \\u0043REATE (m:X) RETURN 1",
    "WITH 1 AS x \\u0043\\u0052EATE (m:X) RETURN 1",
    "MATCH (n) \\u0044ETACH \\u0044ELETE n",
    "WITH 1 AS x \\U00000043REATE (m:X) RETURN 1",
    "WITH 1 AS x // \\u000a CREATE (m:X) RETURN 1",
    "WITH 1 AS x /* \\u002a/ CREATE (m:X) /* */ RETURN 1",
    "MATCH (n) WHERE n.x = 'a\\u0027 CREATE (m:X) //' RETURN 1",
    "RETURN `a\\u0060 AS y",
    "RETURN '\\\\\\u0027' AS x",
    "WITH 1 AS x \\ CREATE (m:X) RETURN 1",
    "UNWIND [1] AS as WITH as CREATE (m:X) RETURN 1",
    "MATCH (n) WHERE n:as CREATE (m:X) RETURN 1",
    "MATCH (n) RETURN n AS create",
    "SHOW TRANSACTIONS YIELD transactionId AS t TERMINATE TRANSACTIONS t YIELD transactionId AS z RETURN z",
    "RETURN 1; ANALYZE GRAPH",
]

READS = [
    "MATCH (n) RETURN n AS `create`",
    "MATCH (n) WHERE n.path = 'C:\\\\users' RETURN n",
    "RETURN '\\\\u0027' AS x",
    "MATCH (n) RETURN n.set AS x;",
    "RETURN 1; MATCH (n) RETURN n",
]


def test_run_cypher_guard_rejects_bypasses():
    for query in BYPASSES:
        assert srv._query_refusal(query), query
        with pytest.raises(ValidationError, match="read-only"):
            run(srv.run_cypher(query))
    for query in READS:
        assert srv._query_refusal(query) is None, query


AMBIGUOUS = {
    "MATCH (n) /***/ ' /* x */ DETACH DELETE n /* ' */ RETURN count(*) AS c": "single '*'",
    "MATCH (n) /* note **/ RETURN n": "single '*'",
    **{
        f"MATCH (n) //{end}'\nDETACH DELETE n //'\nRETURN count(*) AS c": "line break characters"
        for end in ("\u2028", "\u2029", "\x85", "\x0b", "\x0c", "\x1c", "\r")
    },
    "MATCH (n) WHERE n.x = @'\\' DETACH DELETE n //'": "before the quote",
    "RETURN s'{1}' AS x": "before the quote",
    "MATCH (n) RETURN 'open": "has no end",
    "MATCH (n) /* open": "has no end",
}


def test_run_cypher_refuses_only_tokens_that_engines_end_at_different_places():
    for query, fix in AMBIGUOUS.items():
        assert srv._query_refusal(query), query
        with pytest.raises(ValidationError, match=fix) as exc:
            run(srv.run_cypher(query))
        assert exc.value.code == "read_only_query", query
    for query in ("MATCH ()-[r]->() WHERE r.x = $1DELETE r", "MATCH (n) WHERE n.x > 1_000. SET n.x = 1"):
        assert srv._query_refusal(query), query
    g = fresh_graph("cypher_guard_reads")
    original, srv._state.graph = srv._state.graph, g
    try:
        for query in (
            "// DELETE it\nRETURN 1 AS x",
            "RETURN 1 AS x // it's DELETE\r\n",
            "/* CREATE 'a' */ RETURN 1 AS x",
            "/** doc * 2 */ RETURN /**/ 1 AS x",
            "WITH 'DELETE // /* **/ é\u2028' AS s RETURN 1 AS x",
            "WITH \"it's\" AS s, 'a\\'b' AS t RETURN 1 AS x",
            "WITH 1 AS `DELETE /***/ '` RETURN 1 AS x",
        ):
            assert srv._query_refusal(query) is None, query
            if KUZU:
                assert run(srv.run_cypher(query))["rows"] == [{"x": 1}], query
    finally:
        srv._state.graph = original


REFUSALS = {
    "MATCH (n) set n.x = 1": "SET; use the typed tools or insert_facts for writes, and backtick-quote a name that is "
    "only an alias. https://github.com/hydra-db/selfgraph/blob/main/docs/mcp.md lists every blocked keyword.",
    "RETURN '\\u0027' AS x": "a \\u escape; pass text that holds one as a parameter.",
    "RETURN \\x": "a backslash outside a string; remove it or backtick-quote the name that holds it.",
    "RETURN 1; VACUUM graph": "a statement that begins with VACUUM; begin with MATCH, OPTIONAL MATCH, WITH, UNWIND, "
    "RETURN, EXPLAIN, or PROFILE.",
    "(n) RETURN n": "a statement with no opening clause; begin with MATCH, OPTIONAL MATCH, WITH, UNWIND, RETURN, "
    "EXPLAIN, or PROFILE.",
}


def test_2019_run_cypher_names_only_what_it_refused():
    for query, refused in REFUSALS.items():
        with pytest.raises(ValidationError) as exc:
            run(srv.run_cypher(query))
        assert (str(exc.value), exc.value.code) == (f"run_cypher is read-only and refused {refused}", "read_only_query")
    with pytest.raises(ValidationError, match="^run_cypher is read-only and refuses .*: close the string"):
        run(srv.run_cypher("RETURN 'open"))


@needs_mcp
@pytest.mark.skipif(not KUZU, reason="the query is Kuzu's dialect")
def test_2019_run_cypher_returns_50_rows_unless_limit_asks_for_more(server):
    def call(**args):
        return run(server.call_tool("run_cypher", {"query": "UNWIND range(1, 60) AS x RETURN x", **args}))

    for args, count in (({}, 50), ({"limit": 59}, 59), ({"limit": 60}, 60), ({"limit": 10_000}, 60)):
        result = call(**args).structured_content
        assert [row["x"] for row in result["rows"]] == list(range(1, count + 1))
        assert result["truncated"] is (count < 60)
    for limit in (0, 10_001):
        assert call(limit=limit).structured_content["field"] == "limit"


def listed_tools(profile):
    """The tool definitions a profile lists, as sent. @param profile (str): profile. @return (list[dict]): tools."""
    with mcp_session(tools=profile):
        listed = run(srv.build_server().list_tools())
    return [t.model_dump(by_alias=True, exclude_none=True, mode="json") for t in listed]


@needs_mcp
@pytest.mark.parametrize(
    ("profile", "most"), [("core", 62_100), ("write", 170_500), ("admin", 187_400), ("all", 220_500)]
)
def test_2019_tool_definitions_stay_small(profile, most):
    assert sum(len(json.dumps(tool, separators=(",", ":"))) for tool in listed_tools(profile)) <= most


@needs_mcp
def test_2019_descriptions_fit_the_profile_and_aliases_are_short():
    core, tools = ({t["name"]: t for t in listed_tools(profile)} for profile in ("core", "all"))
    assert "create_*" not in core["insert_facts"]["description"]
    assert "create_*" in tools["insert_facts"]["description"]
    retry = "retry a write that failed partway as it was, but correct a refused input (retryable: false) first."
    limits = (
        "Below the admin profile, schema_mode cannot be looser than the server's, schema cannot replace the server's, "
        "and relations cannot list certifications; in core, contradiction also cannot be supersede or llm above the "
        "server's, nor schema set a max_count while the mode in effect retires relations."
    )
    for name in ("text", "facts"):
        description = " ".join(core[f"insert_{name}"]["description"].split())
        assert retry in description and limits in description
        assert "docs/mcp.md" not in description
        alias = f"Alias of insert_{name}: the same upsert, arguments, and result."
        assert tools[f"upsert_{name}"]["description"] == alias
    assert tools["run_cypher"]["outputSchema"]["properties"] == {"truncated": {"type": "boolean"}}


def test_run_cypher_guard_rejects_show_statements():
    for query in (
        "SHOW TRANSACTIONS",
        "SHOW TRANSACTIONS YIELD currentQuery, parameters RETURN currentQuery, parameters",
        "SHOW DATABASE SETTINGS",
        "show users",
        "SHOW PRIVILEGES",
        "EXPLAIN SHOW SETTINGS",
        "RETURN 1; SHOW CONFIG",
    ):
        assert srv._query_refusal(query), query
        with pytest.raises(ValidationError, match="read-only") as exc:
            run(srv.run_cypher(query))
        assert exc.value.code == "read_only_query"
    for query in ("MATCH (n) RETURN n.show AS x", "MATCH (n) RETURN n AS `show`", "RETURN 'SHOW USERS' AS x"):
        assert srv._query_refusal(query) is None, query


def test_run_cypher_guard_recognizes_adjacent_keyword_tokens():
    for fragment in ("42SET", ".5SET", "1.SET", "1.5e+2SET", "'text'SET", "/* text */SET", "]SET"):
        assert srv._query_refusal(f"RETURN {fragment}"), fragment
    for fragment in ("offset42SET", "n.set", "{set: 42}", "'42SET'", ".5e+2"):
        assert srv._query_refusal(f"RETURN {fragment}") is None, fragment


def test_raw_cypher_limits_before_store_dispatch():
    store = AsyncMock()
    store.run_cypher.return_value = CypherResult()
    graph = selfgraph.SelfGraph(store=store)
    prefix = "RETURN 1 // "
    exact_bytes = prefix + "é" * ((65_536 - len(prefix)) // 2)
    for query, limit in (
        (exact_bytes + "é", "maximum length of 65536 UTF-8 bytes"),
        ("RETURN " + "([{item:" * 11 + "1" + "}])" * 11, "maximum nesting depth of 32"),
    ):
        with pytest.raises(ValidationError, match=limit) as exc:
            run(graph.run_cypher(query))
        assert (exc.value.code, exc.value.field) == ("cypher_query_limit", "query")
    store.initialize.assert_not_called()
    store.run_cypher.assert_not_called()
    ignored = "([{ " * 33
    for query in (
        exact_bytes,
        "RETURN " + "(" * 32 + "1" + ")" * 32,
        f"RETURN '{ignored}' AS `{ignored}` /* {ignored} */",
    ):
        assert run(graph.run_cypher(query)) == CypherResult()
        store.run_cypher.assert_awaited_with(query, None, timeout=30.0, max_rows=10_000)


def test_event_time_and_metadata_reach_the_sdk_and_empty_updates_fail():
    with mcp_session():
        run(srv.create_entity("Jane", "Person"))
        run(srv.create_entity("Acme", "Company"))
        rel = run(srv.create_relation("person:jane", "WORKS_AT", "company:acme", event_time="2020-01-02T03:04:05Z"))
        assert rel["event_time"] == "2020-01-02T03:04:05Z"
        updated = run(srv.update_relation(rel["id"], set_properties={"w": 1}, event_time="2021-01-01T00:00:00+00:00"))
        assert updated["event_time"].startswith("2021-01-01")
        pref = run(srv.create_preference("person:jane", "employer", "company:acme", event_time="2019-05-05"))
        assert pref["event_time"].startswith("2019-05-05")
        pref = run(srv.update_preference(pref["id"], strength=0.5, event_time="2022-02-02T00:00:00+00:00"))
        assert pref["event_time"].startswith("2022-02-02")
        dec = run(
            srv.create_decision(
                "Join Acme", [rel["id"]], summary="s", rationale="r", event_time="2020-06-01T00:00:00+00:00"
            )
        )
        assert dec["event_time"].startswith("2020-06-01")
        kept = run(srv.update_decision(dec["id"], title="Join Acme Inc", summary=None, event_time=None))
        assert (kept["summary"], kept["rationale"], kept["event_time"][:10]) == ("s", "r", "2020-06-01")
        cleared = run(srv.update_decision(dec["id"], clear=["summary", "event_time"]))
        assert (cleared["summary"], cleared["rationale"], cleared["event_time"]) == (None, "r", None)
        with pytest.raises(ValidationError, match="event_time"):
            run(srv.create_relation("person:jane", "KNOWS", "company:acme", event_time="not a date"))
        result = run(
            srv.insert_text("Jane works at Acme.", source_id="note", event_time="2018-01-01", metadata={"k": 1})
        )
        assert result["source_id"] == "note"
        with pytest.raises(ValidationError, match="nothing to update"):
            run(srv.update_decision(dec["id"]))
        with pytest.raises(ValidationError, match="text cannot be empty or whitespace"):
            run(srv.insert_text("   "))
        with pytest.raises(ValidationError, match="invalid now: 'soon' is not an ISO 8601 date or time"):
            run(srv.maintenance_decay(now="soon", dry_run=True))


def test_source_tools_list_get_retire_and_erase():
    with mcp_session():
        run(srv.insert_facts({"entities": [{"type": "Person", "name": "Ann"}]}, source_id="crm"))
        run(srv.insert_facts({"entities": [{"type": "Person", "name": "Bob"}]}, source_id="wiki"))
        assert [s["source_id"] for s in run(srv.list_sources())["items"]] == ["crm", "wiki"]
        assert run(srv.get_source("crm"))["entities"] == 1
        assert run(srv.get_source("nope")) is None
        plan = run(srv.forget_source("crm", "erase", dry_run=True))
        assert (plan["dry_run"], plan["erased"], plan["deleted_entities"]) == (True, ["person:ann"], 0)
        with pytest.raises(ValidationError, match="dry_run applies only to mode 'erase'"):
            run(srv.forget_source("crm", "retire", dry_run=True))
        assert run(srv.forget_source("wiki", "retire"))["source_id"] == "wiki"
        assert run(srv.get_source("wiki"))["retired_at"] is not None
        assert run(srv.forget_source("crm", "erase"))["deleted_entities"] == 1
        assert [s["source_id"] for s in run(srv.list_sources())["items"]] == ["wiki"]


@needs_mcp
def test_server_metadata_tools_and_annotations(server):
    version = getattr(server, "version", None) or server._mcp_server.version
    assert version == selfgraph.__version__
    assert logging.getLogger("mcp").level == logging.NOTSET
    listed = run(server.list_tools())
    names = [t.name for t in listed]
    assert len(names) == len(TOOL_NAMES) == 69
    assert sorted(names) == sorted(TOOL_NAMES)
    tools = {t.name: t.annotations.model_dump(by_alias=True) for t in listed}
    for name in (
        "graph_diff",
        "get_entity",
        "list_relations",
        "relation_versions",
        "entity_evidence",
        "run_cypher",
        "retrieve",
        "check_citations",
        "find_entities",
        "neighbors",
        "search",
        "find_path",
    ):
        assert tools[name]["readOnlyHint"] is True
    for name in (
        "delete_entity",
        "maintenance_prune",
        "maintenance_dedupe_relations",
        "maintenance_rename_type",
        "maintenance_migrate_attributes",
    ):
        assert tools[name]["destructiveHint"] is True and tools[name]["idempotentHint"] is True
    for name in ("merge_entities", "retype_entity"):
        assert tools[name]["destructiveHint"] is True and tools[name]["idempotentHint"] is False
    assert tools["forget_source"]["destructiveHint"] is True and tools["forget_source"]["idempotentHint"] is False
    assert tools["get_source"]["readOnlyHint"] is True and tools["list_sources"]["readOnlyHint"] is True
    assert tools["create_entity"]["destructiveHint"] is False and tools["create_entity"]["idempotentHint"] is False
    assert tools["insert_facts"]["idempotentHint"] is True
    assert tools["sync_folder"]["destructiveHint"] is False and tools["sync_folder"]["idempotentHint"] is True
    assert tools["list_namespaces"]["readOnlyHint"] is True
    assert tools["use_namespace"]["destructiveHint"] is False and tools["use_namespace"]["idempotentHint"] is True
    assert tools["insert_text"]["openWorldHint"] is False
    assert all(hints["openWorldHint"] is False for hints in tools.values())
    assert "case or spacing" in srv.update_entity.__doc__


@needs_mcp
def test_search_skips_a_decision_and_its_description_points_to_retrieve(server):
    run(srv.insert_facts({"decisions": [{"title": "Use Postgres for billing"}]}))
    assert run(srv.search("billing"))["hits"] == []
    doc = " ".join(srv.search.__doc__.split())
    assert "Decisions, preferences, and relations are not hits" in doc
    assert "no hits does not mean the graph holds nothing on the topic: call retrieve for them" in doc


@needs_mcp
def test_call_tool_arguments_results_and_errors(server):
    run(srv.insert_facts(AB_FACTS))
    dec = run(srv.create_decision("Pick", ["relation:ab"], summary="s", rationale="r"))

    async def update(args):
        await server.call_tool("update_decision", {"id": dec["id"], **args})
        return await srv.get_decision(dec["id"])

    assert run(update({"title": "Pick it"}))["summary"] == "s"
    got = run(update({"title": "Pick again", "summary": None}))
    assert (got["summary"], got["rationale"]) == ("s", "r")
    assert run(update({"clear": ["summary"]}))["summary"] is None
    for tool, missing in (
        ("get_entity", "x:missing"),
        ("get_relation", "relation:missing"),
        ("get_preference", "preference:missing"),
        ("get_decision", "decision:missing"),
    ):
        result = run(server.call_tool(tool, {"id": missing}))
        assert [c.text for c in result.content] == ["null"]
        assert result.structured_content == {"result": None}
    result = run(server.call_tool("relation_versions", {"id": "relation:ab"}))
    assert len(result.content) == 1
    assert [v["revision"] for v in json.loads(result.content[0].text)] == [1]
    assert result.structured_content == {"result": json.loads(result.content[0].text)}
    assert tool_failure(server, "list_entities", {"limit": 0}) == {
        "error": "invalid arguments: limit: must be >= 1",
        "error_type": "ValidationError",
        "code": "invalid_argument",
        "field": "limit",
        "retryable": False,
        **error_links("invalid_argument"),
        "tool": "list_entities",
    }
    assert tool_failure(server, "list_entities", {"limit": -1}) == {
        "error": "invalid arguments: limit: must be >= 1",
        "error_type": "ValidationError",
        "code": "invalid_argument",
        "field": "limit",
        "retryable": False,
        "tool": "list_entities",
    }
    empty_type = tool_failure(server, "list_relations", {"type": ""})
    assert (empty_type["error"], empty_type["code"]) == ("relation type cannot be empty", "invalid_argument")
    assert tool_failure(server, "update_relation", {"id": "relation:x", "properties": {"a": 1}}) == {
        "error": "unknown option 'properties' for update_relation; did you mean 'set_properties'? "
        "(valid options: id, set_properties, remove_properties, event_time, evidence)",
        "error_type": "ValidationError",
        "code": "unknown_key",
        "field": "properties",
        "retryable": False,
        **error_links("unknown_key"),
        "tool": "update_relation",
    }
    query = tool_failure(server, "find_entities", {"query": "Priya"})
    assert (query["error"], query["code"], query["field"]) == (
        "unknown option 'query' for find_entities; did you mean 'name'? "
        "(valid options: name, external_id, type, fuzzy, limit)",
        "unknown_key",
        "query",
    )
    for tool, args, message in (
        (
            "get_schema",
            {"format": "bogus"},
            "invalid arguments: format: expected 'selfgraph', 'neo4j', 'ossie' or 'ogs'",
        ),
        ("create_entity", {"name": "a"}, "invalid arguments: type: field required"),
        ("list_entities", {"limit": "x"}, "invalid arguments: limit: expected number"),
    ):
        failure = tool_failure(server, tool, args)
        assert (failure["error"], failure["code"], failure["field"]) == (
            message,
            "invalid_argument",
            message.split(": ")[1],
        )
    for flag in ("no", "false", "0", 0, None):
        for tool, args in (
            ("maintenance_prune", {"min_relevance": 0.5}),
            ("maintenance_decay", {}),
            ("maintenance_dedupe_relations", {}),
        ):
            assert tool_failure(server, tool, {**args, "dry_run": flag})["field"] == "dry_run"
        assert tool_failure(server, "list_relations", {"include_invalidated": flag})["field"] == "include_invalidated"
        assert (
            tool_failure(server, "relation_versions", {"id": "relation:ab", "newest_first": flag})["field"]
            == "newest_first"
        )
    assert sorted(e["id"] for e in run(srv.list_entities())["items"]) == ["t:a", "t:b"]
    for tool, args in (
        ("list_decisions", {"status": "bogus"}),
        ("list_preferences", {"stance": "bogus"}),
        ("create_decision", {"title": "D", "steps": ["relation:ab"], "status": "bogus"}),
    ):
        assert tool_failure(server, tool, args)["error"].startswith("invalid arguments: ")


NUMBER_ARGUMENT_CASES = [
    ("list_entities", {"limit": "5"}, "limit: expected number"),
    ("list_entities", {"limit": True}, "limit: expected number"),
    ("retrieve", {"query": "x", "depth": "2"}, "depth: expected number"),
    ("check_answerable", {"question": "x", "depth": False}, "depth: expected number"),
    ("maintenance_decay", {"half_life_days": "30"}, "half_life_days: expected number"),
    ("maintenance_prune", {"min_relevance": True}, "min_relevance: expected number"),
    (
        "create_preference",
        {"subject_entity": "t:a", "key": "k", "value_entity": "t:b", "strength": "0.5"},
        "strength: expected number",
    ),
    ("create_decision", {"title": "t", "steps": None}, "steps: expected array"),
]


@pytest.mark.parametrize(("tool", "args", "message"), NUMBER_ARGUMENT_CASES)
def test_number_arguments_and_steps_are_checked_like_typescript(server, tool, args, message):
    assert tool_failure(server, tool, args) == {
        "error": f"invalid arguments: {message}",
        "error_type": "ValidationError",
        "code": "invalid_argument",
        "field": message.split(":")[0],
        "retryable": False,
        **error_links("invalid_argument"),
        "tool": tool,
    }


MCP_ERROR_CASES = [
    ("retrieve", {"query": "x", "k": 0}, "invalid arguments: k: must be >= 1", "k"),
    ("retrieve", {"query": "x", "max_nodes": -1}, "invalid arguments: max_nodes: must be >= 1", "max_nodes"),
    ("retrieve", {"query": "x", "budget_tokens": 0}, "invalid arguments: budget_tokens: must be >= 1", "budget_tokens"),
    ("retrieve", {"query": "x", "k": 9007199254740992}, "invalid arguments: k: must be <= 9007199254740991", "k"),
    ("list_entities", {"limit": -9007199254740992}, "invalid arguments: limit: must be >= -9007199254740991", "limit"),
    (
        "code_impact",
        {"entity_id": "function:a", "max_depth": -9007199254740992},
        "invalid arguments: max_depth: must be >= -9007199254740991",
        "max_depth",
    ),
    (
        "code_impact",
        {"entity_id": "function:a", "max_depth": -9007199254740993},
        "invalid arguments: max_depth: must be >= -9007199254740991",
        "max_depth",
    ),
    ("maintenance_migrate_attributes", {"type": "T"}, "invalid arguments: action: field required", "action"),
    (
        "retrieve",
        {"query": "x", "as_of": "soon"},
        "invalid as_of: 'soon' is not an ISO 8601 date or time (e.g. 2024-01-02T03:04:05Z) or a relative time (e.g. 7d)",
        "as_of",
    ),
    ("check_answerable", {"question": "x", "depth": 0}, "invalid arguments: depth: must be >= 1", "depth"),
    ("check_answerable", {"question": "x", "depth": 5}, "invalid arguments: depth: must be <= 4", "depth"),
    ("maintenance_decay", {"half_life_days": 0}, "invalid arguments: half_life_days: must be > 0", "half_life_days"),
    ("maintenance_decay", {"half_life_days": -2.0}, "invalid arguments: half_life_days: must be > 0", "half_life_days"),
    (
        "maintenance_decay",
        {"now": "soon"},
        "invalid now: 'soon' is not an ISO 8601 date or time (e.g. 2024-01-02T03:04:05Z) or a relative time (e.g. 7d)",
        "now",
    ),
    ("maintenance_prune", {"min_relevance": 2}, "invalid arguments: min_relevance: must be <= 1", "min_relevance"),
    (
        "maintenance_prune",
        {"older_than": "soon"},
        "invalid older_than: 'soon' is not an ISO 8601 date or time (e.g. 2024-01-02T03:04:05Z) or a relative time (e.g. 7d)",
        "older_than",
    ),
    (
        "insert_facts",
        {"facts": {}, "resolver": "bogus"},
        "invalid arguments: resolver: expected 'exact', 'default', 'fuzzy' or 'llm'",
        "resolver",
    ),
    (
        "insert_text",
        {"text": "x", "resolver": "bogus"},
        "invalid arguments: resolver: expected 'exact', 'default', 'fuzzy' or 'llm'",
        "resolver",
    ),
    (
        "create_preference",
        {"subject_entity": "t:a", "key": "k", "value_entity": "t:b", "strength": 2},
        "invalid arguments: strength: must be <= 1",
        "strength",
    ),
    (
        "create_relation",
        {"from_entity": "t:a", "type": "R", "to_entity": "t:b", "evidence": [{"source_id": "s", "confidence": 2}]},
        "evidence confidence must be between 0 and 1, got 2",
        None,
    ),
    (
        "graph_diff",
        {"since": "soon"},
        "invalid since: 'soon' is not an ISO 8601 date or time (e.g. 2024-01-02T03:04:05Z) or a relative time (e.g. 7d)",
        "since",
    ),
]


@needs_mcp
@pytest.mark.parametrize(("tool", "args", "message", "field"), MCP_ERROR_CASES)
def test_330_bad_arguments_give_the_same_error_text_and_field_as_typescript(server, tool, args, message, field):
    failure = tool_failure(server, tool, args)
    assert (failure["error"], failure["code"], failure.get("field")) == (message, "invalid_argument", field)


SCHEMA_BOUND_CASES = [
    ("list_entities", {"limit": 5000}, "limit: must be <= 1000"),
    ("graph_diff", {"since": "1d", "limit": 0}, "limit: must be >= 1"),
    ("neighbors", {"entity_id": "person:x", "depth": 9}, "depth: must be <= 4"),
    ("find_path", {"from_id": "t:a", "to_id": "t:b", "direction": "up"}, "direction: expected 'out', 'in' or 'both'"),
    ("retrieve", {"query": "x", "strategy": "bogus"}, "strategy: expected 'bfs', 'dfs' or 'ppr'"),
    ("retrieve", {"query": "x", "seeds": "vectors"}, "seeds: expected 'bm25', 'synonyms' or 'embeddings'"),
    (
        "retrieve",
        {"query": "x", "context_format": "html"},
        "context_format: expected 'prompt', 'compact', 'markdown' or 'json'",
    ),
    ("search", {"query": "x", "kinds": ["edge"]}, "kinds[0]: expected 'entity' or 'passage'"),
    ("code_impact", {"entity_id": "function:a", "max_depth": 0}, "max_depth: must be >= 1"),
    ("code_impact", {"entity_id": "function:a", "max_depth": 1e300}, "max_depth: must be <= 9007199254740991"),
    ("retrieve", {"query": "x", "k": -9007199254740992}, "k: must be >= -9007199254740991"),
    ("retrieve", {"query": "x", "depth": -9007199254740992}, "depth: must be >= -9007199254740991"),
    ("neighbors", {"entity_id": "person:x", "limit": 1e300}, "limit: must be <= 9007199254740991"),
    ("maintenance_rename_type", {"old": "A", "new": "B", "kind": "edge"}, "kind: expected 'entity' or 'relation'"),
    ("maintenance_duplicate_entities", {"threshold": 0}, "threshold: must be > 0"),
    (
        "check_answerable",
        {"question": "x", "terms": ["🚀" * 501]},
        "terms[0]: string should have at most 500 characters",
    ),
]


@needs_mcp
@pytest.mark.parametrize(("tool", "args", "message"), SCHEMA_BOUND_CASES)
def test_937_arguments_outside_the_schema_fail_with_the_typescript_text(server, tool, args, message):
    failure = tool_failure(server, tool, args)
    assert (failure["error"], failure["field"]) == (f"invalid arguments: {message}", message.split(":")[0])


@needs_mcp
def test_937_tool_schemas_carry_the_runtime_bounds_and_enums(server):
    tools = {t.name: t.input_schema["properties"] for t in run(server.list_tools())}
    assert (tools["list_entities"]["limit"]["minimum"], tools["list_entities"]["limit"]["maximum"]) == (1, 1000)
    assert (tools["neighbors"]["depth"]["minimum"], tools["neighbors"]["depth"]["maximum"]) == (1, 4)
    assert tools["find_path"]["max_depth"]["maximum"] == 4
    assert tools["neighbors"]["direction"]["enum"] == ["out", "in", "both"]
    assert tools["retrieve"]["strategy"]["anyOf"][0]["enum"] == ["bfs", "dfs", "ppr"]
    assert tools["retrieve"]["context_format"]["enum"] == ["prompt", "compact", "markdown", "json"]


@needs_mcp
def test_1317_insert_facts_schema_is_typed_and_takes_endpoints_by_type_and_name(server):
    facts = {t.name: t.input_schema["properties"] for t in run(server.list_tools())}["insert_facts"]["facts"]
    assert facts["additionalProperties"] is False
    for key, model in (
        ("entities", EntityInput),
        ("relations", RelationInput),
        ("preferences", PreferenceInput),
        ("decisions", DecisionTraceInput),
    ):
        item = facts["properties"][key]["items"]
        assert (list(item["properties"]), item["additionalProperties"]) == (list(model.model_fields), False)
        assert all(prop.get("description") for prop in item["properties"].values())
    assert facts["properties"]["relations"]["items"]["properties"]["from_entity"]["anyOf"][1]["required"] == [
        "type",
        "name",
    ]
    entities = [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}]
    by_name = {"from_entity": {"type": "Person", "name": "Ann"}, "type": "WORKS_AT", "to_entity": entities[1]}
    done = run(server.call_tool("insert_facts", {"facts": {"entities": entities, "relations": [by_name]}}))
    assert not done.is_error, done.content[0].text
    assert run(srv.list_relations())["items"][0]["from_entity"] == "person:ann"
    bare = {"from_entity": "Ann", "type": "WORKS_AT", "to_entity": "Acme"}
    failure = tool_failure(server, "insert_facts", {"facts": {"relations": [bare]}})
    assert failure["error"] == (
        "unknown references (relations[0].from_entity='Ann', relations[0].to_entity='Acme'); entity references must "
        "be entity ids ('type:name') or {type, name} objects naming an entity in these facts or already in the graph, "
        "and placeholders stores a placeholder for each missing entity instead"
    )


@needs_mcp
def test_1777_insert_text_facts_schema_is_the_insert_facts_schema(server):
    tools = {t.name: t.input_schema["properties"] for t in run(server.list_tools())}
    typed, null = tools["insert_text"]["facts"]["anyOf"]
    assert ({**typed, "title": "Facts"}, null) == (tools["insert_facts"]["facts"], {"type": "null"})


@needs_mcp
def test_937_graph_diff_timeline_returns_json_through_the_server(server):
    run(server.call_tool("create_entity", {"name": "A", "type": "Person"}))
    result = run(server.call_tool("graph_diff", {"since": "1d", "timeline": True}))
    assert not result.is_error, result.content[0].text
    view = json.loads(result.content[0].text)
    assert view == result.structured_content
    assert view["since"].endswith("Z") and view["until"].endswith("Z")
    assert [(e["change"], e["record"]["id"]) for e in view["events"]] == [("entity_created", "person:a")]


@needs_mcp
def test_unknown_tool_is_a_structured_invalid_argument_error(server):
    assert tool_failure(server, "list_entitys", {}) == {
        "error": "unknown tool 'list_entitys'; did you mean 'list_entities'?",
        "error_type": "ValidationError",
        "code": "invalid_argument",
        "retryable": False,
        **error_links("invalid_argument"),
        "tool": "list_entitys",
    }
    assert tool_failure(server, "nonexistent_tool", {"a": 1}) == {
        "error": "unknown tool 'nonexistent_tool'",
        "error_type": "ValidationError",
        "code": "invalid_argument",
        "retryable": False,
        "tool": "nonexistent_tool",
    }


@needs_mcp
def test_1001_descriptions_are_plain_and_errors_name_mcp_tools(server):
    descriptions = {t.name: t.description for t in run(server.list_tools())}
    for name, phrase in (("update_decision", "null field keeps"), ("maintenance_migrate_attributes", "dry_run false")):
        assert phrase in descriptions[name] and "@" not in descriptions[name]
    run(server.call_tool("create_entity", {"name": "A", "type": "Person"}))
    failure = tool_failure(server, "update_entity", {"id": "person:a", "type": "Company"})
    assert failure["error"] == "type is part of the id 'person:a'; call retype_entity to change its type"
    note = run(server.call_tool("maintenance_prune", {"min_relevance": 0.5})).structured_content["note"]
    assert note == "no items have a relevance score yet; call maintenance_decay with dry_run false first"


@needs_mcp
def test_insert_facts_description_names_sqlite_with_the_stores_that_roll_back(server):
    descriptions = {t.name: t.description for t in run(server.list_tools())}
    assert "atomic on transactional backends (SQLite, Neo4j, Memgraph)" in descriptions["insert_facts"]


@needs_mcp
def test_server_announces_only_tools_and_that_their_list_never_changes(server):
    lowlevel = getattr(server, "_lowlevel_server", None) or server._mcp_server
    capabilities = lowlevel.create_initialization_options().capabilities.model_dump(by_alias=True, exclude_none=True)
    assert {key: value for key, value in capabilities.items() if value} == {"tools": {"listChanged": False}}


def test_insert_text_and_graph_diff_descriptions_match_what_the_tools_do(server):
    tools = {t.name: t for t in run(server.list_tools())}
    assert tools["insert_text"].annotations.model_dump(by_alias=True)["idempotentHint"] is False
    assert "It is not idempotent" in tools["insert_text"].description
    assert "Idempotent:" not in tools["insert_text"].description
    assert "@param" not in tools["graph_diff"].description and "@return" not in tools["graph_diff"].description


def test_draft_schema_from_tables_refuses_an_empty_table_list(server):
    failure = tool_failure(server, "draft_schema_from_tables", {"tables": []})
    assert (failure["error"], failure["field"], failure["code"]) == (
        "tables cannot be empty",
        "tables",
        "invalid_argument",
    )


def test_maintenance_decay_returns_the_lowest_scores_and_counts_unless_full_result(server):
    entities = [{"type": "Thing", "name": f"Item {i}"} for i in range(60)]
    run(server.call_tool("insert_facts", {"facts": {"entities": entities}}))
    decay = run(server.call_tool("maintenance_decay", {})).structured_content
    scores = list(decay["entities"].values())
    assert (len(scores), decay["counts"], decay["truncated"]) == (50, {"entities": 60, "relations": 0}, True)
    assert scores == sorted(scores)
    full = run(server.call_tool("maintenance_decay", {"full_result": True})).structured_content
    assert len(full["entities"]) == 60 and "counts" not in full


def test_a_session_gets_each_code_hint_once_and_each_new_warning_code_hint(server):
    schema = {"entities": [{"name": "Person"}]}
    first = run(
        server.call_tool("insert_facts", {"facts": {"entities": [{"name": "B", "type": "Company"}]}, "schema": schema})
    )
    again = run(
        server.call_tool("insert_facts", {"facts": {"entities": [{"name": "C", "type": "Company"}]}, "schema": schema})
    )
    assert first.structured_content["warning_hints"] == {"unknown_entity_type": WARNING_HINTS["unknown_entity_type"]}
    assert "warning_hints" not in again.structured_content
    missing = tool_failure(server, "delete_entity", {"id": "company:bb"})
    assert missing["error"].endswith("; did you mean 'company:b'?")
    assert [missing["tool"], missing["hint"]] == ["delete_entity", HINTS["not_found"]]
    assert "hint" not in tool_failure(server, "delete_entity", {"id": "company:bb"})
    assert tool_failure(server, "list_entities", {"limit": "x"})["hint"] == HINTS["invalid_argument"]
    assert "hint" not in tool_failure(server, "list_entities", {"limit": "x"})
    other = srv.build_server()
    assert tool_failure(other, "delete_entity", {"id": "company:bb"})["hint"] == HINTS["not_found"]
    assert tool_failure(other, "list_entities", {"limit": "x"})["hint"] == HINTS["invalid_argument"]


def test_mcp_warning_hints_name_only_what_the_served_profile_has():
    core = mcp_warning_hints("core")
    assert core.keys() == WARNING_HINTS.keys()
    core_codes = ("contradiction", "preference_value_changed", "entity_merged", "duplicate_name", "merge_self_loop")
    for code in core_codes:
        assert core[code] != WARNING_HINTS[code] and "--tools write" in core[code]
    assert "supersede" not in core["contradiction"]
    assert "delete_preference" not in core["preference_value_changed"]
    for tools in ("core", "write", "admin", "all"):
        assert "retrieve marks them as a conflict" in mcp_warning_hints(tools)["preference_value_changed"]
    assert "unmerge_entity" not in core["entity_merged"]
    assert "unmerge_entity" not in core["merge_self_loop"]
    assert "merge_entities" not in core["duplicate_name"] and "entities.merge" not in core["duplicate_name"]
    for code in ("basic_extraction", "ner_extraction", "caseless_script"):
        assert "`facts`" in core[code] and "`insert_text`" in core[code] and "Configure an LLM" not in core[code]
    assert "`facts`" in core["prompts_ignored"] and "`insert_text`" in core["prompts_ignored"]
    assert "--redact false" in core["redacted"] and "`redact` off" not in core["redacted"]
    mcp_overrides = (
        "basic_extraction",
        "ner_extraction",
        "caseless_script",
        "prompts_ignored",
        "redacted",
        "relation_reasserted",
        "dropped_off_schema",
        "source_skipped",
        "source_failed",
        "extraction_settings_changed",
        "source_unchanged",
    )
    for tools in ("write", "admin", "all"):
        hints = mcp_warning_hints(tools)
        for code in ("contradiction", "preference_value_changed", "entity_merged"):
            assert hints[code] == WARNING_HINTS[code]
        assert hints["duplicate_name"] != WARNING_HINTS["duplicate_name"]
        assert "`merge_entities`" in hints["duplicate_name"]
        assert "`unmerge_entity`" in hints["merge_self_loop"]
        assert hints["merge_self_loop"] != WARNING_HINTS["merge_self_loop"]
        for code in mcp_overrides:
            assert hints[code] == core[code] and hints[code] != WARNING_HINTS[code]
    served = {fn.__name__ for fn in srv._served_tools(False, "core")}
    named = {
        name for hint in core.values() for name in TOOL_NAMES if re.search(rf"\b{re.escape(name)}\b", hint) is not None
    }
    assert named <= served


@needs_mcp
def test_core_profile_sends_the_warning_hints_it_can_follow():
    schema = {
        "entities": [{"name": "Person"}, {"name": "Company"}],
        "relations": [{"type": "LIVES_IN", "from": {"types": ["Person"], "max_count": 1}}],
    }
    core = mcp_warning_hints("core")
    with mcp_session("hints-core", tools="core", schema=schema):
        server = srv.build_server()
        run(
            server.call_tool(
                "insert_facts",
                {
                    "facts": {
                        "entities": [
                            {"name": "Ana", "type": "Person"},
                            {"name": "Berlin", "type": "Company"},
                            {"name": "Lisbon", "type": "Company"},
                        ],
                        "relations": [{"from_entity": "person:ana", "type": "LIVES_IN", "to_entity": "company:berlin"}],
                    }
                },
            )
        )
        moved = run(
            server.call_tool(
                "insert_facts",
                {
                    "facts": {
                        "relations": [{"from_entity": "person:ana", "type": "LIVES_IN", "to_entity": "company:lisbon"}]
                    }
                },
            )
        )
        assert moved.structured_content["warning_hints"] == {"contradiction": core["contradiction"]}
        text = run(server.call_tool("insert_text", {"text": "Ana moved to Porto.", "source_id": "note:move"}))
        assert text.structured_content["warning_hints"]["basic_extraction"] == core["basic_extraction"]


def test_whole_floats_pass_as_integers_and_integers_as_numbers(server):
    assert json.loads(run(server.call_tool("list_entities", {"limit": 5.0})).content[0].text) == {}
    decay = json.loads(run(server.call_tool("maintenance_decay", {"half_life_days": 7})).content[0].text)
    assert decay["half_life_days"] == 7


def test_run_cypher_needs_every_parameter_and_ids_need_their_prefix():
    with mcp_session():
        with pytest.raises(ValidationError, match=r"missing parameter \$a$"):
            run(srv.run_cypher("RETURN $a AS a, '$b' AS b // $c"))
        if FULL_CYPHER:
            assert run(srv.run_cypher("RETURN $a AS a", {"a": 1, "b": 2}))["rows"] == [{"a": 1}]
        for call, kind in (
            (srv.relation_evidence("my-rel"), "relation"),
            (srv.update_relation("my-rel", set_properties={"a": 1}), "relation"),
            (srv.preference_versions("my-pref"), "preference"),
            (srv.update_decision("my-dec", title="x"), "decision"),
        ):
            with pytest.raises(ValidationError, match=f"{kind} id must start with '{kind}:'"):
                run(call)


def test_run_cypher_rejects_an_empty_kuzu_param_with_the_parameter_field(server):
    if not KUZU:
        pytest.skip("the empty-container error is Kuzu-specific")
    failure = tool_failure(server, "run_cypher", {"query": "RETURN $x AS x", "params": {"x": []}})
    assert {key: failure[key] for key in ("error", "error_type", "code", "field", "tool")} == {
        "error": f"parameter 'x' is an empty list, which {EmbeddedStore.engine} cannot type; pass a non-empty list",
        "error_type": "ValidationError",
        "code": "invalid_argument",
        "field": "x",
        "tool": "run_cypher",
    }


def test_facts_evidence_versions_dry_runs_and_decision_steps():
    with mcp_session():
        out = run(srv.insert_facts(AB_FACTS, source_id="s1", event_time="2020-05-01", full_result=True))
        assert out["relations"][0]["event_time"] == "2020-05-01T00:00:00Z"
        again = run(srv.insert_facts(AB_FACTS, source_id="s2", full_result=True))
        assert again["relations"][0]["event_time"] == "2020-05-01T00:00:00Z"
        assert run(srv.insert_facts(AB_FACTS, source_id="s2"))["relations"] == ["relation:ab"]
        assert run(srv.get_entity("t:a"))["source_count"] == 2
        first = run(srv.entity_evidence("t:a", limit=1))
        rest = run(srv.entity_evidence("t:a", limit=1, cursor=first["next_cursor"]))
        assert sorted(e["source_id"] for e in first["items"] + rest["items"]) == ["s1", "s2"]
        assert rest["next_cursor"] is None
        evidence = [{"source_id": "doc-1", "quote": "A knows B", "confidence": 0.9}]
        created = run(srv.create_relation("t:b", "LIKES", "t:a", evidence=evidence))
        assert run(srv.relation_evidence(created["id"]))["items"][0]["quote"] == "A knows B"
        run(srv.update_relation("relation:ab", set_properties={"w": 2}, evidence=[{"source_id": "doc-2"}]))
        sources = sorted(e["source_id"] for e in run(srv.relation_evidence("relation:ab"))["items"])
        assert sources == ["doc-2", "s1", "s2"]
        assert run(srv.get_relation("relation:ab"))["type"] == "KNOWS"
        assert [v["revision"] for v in run(srv.relation_versions("relation:ab"))] == [2, 1]

        assert "deleted" not in run(srv.maintenance_prune(min_relevance=0.5))
        assert "deleted" not in run(srv.maintenance_dedupe_relations())
        assert "deleted" in run(srv.maintenance_dedupe_relations(dry_run=False))
        assert run(srv.create_decision("No steps"))["steps"] == []
        dec = run(srv.create_decision("Pick", ["relation:ab"], summary="s"))
        assert run(srv.update_decision(dec["id"], steps=[]))["steps"] == []
        run(srv.update_decision(dec["id"], steps=["relation:ab"]))
        cleared = run(srv.update_decision(dec["id"], clear=["steps", "summary"]))
        assert (cleared["steps"], cleared["summary"]) == ([], None)
        with pytest.raises(ValidationError, match="cannot both set and clear 'summary'"):
            run(srv.update_decision(dec["id"], summary="x", clear=["summary"]))

        schema = {"entities": [{"name": "Person"}]}
        with pytest.raises(ValidationError, match="unknown type"):
            run(srv.insert_facts({"entities": [{"name": "X", "type": "T"}]}, schema=schema, schema_mode="strict"))
        result = run(srv.insert_text("Ann met Bob.", schema=schema, schema_mode="off", instructions={"entities": "x"}))
        assert "prompts_ignored" in [w["code"] for w in result["warnings"]]


def test_update_preference_passes_clear_to_the_library():
    run(srv.close())
    srv._state.graph, calls = preference_update_recorder()
    try:
        run(srv.update_preference("preference:p", clear=["strength", "about_entity"]))
    finally:
        srv._state.graph = None
    assert calls == [("preference:p", {"clear": ["strength", "about_entity"]})]


def test_run_stdio_validates_settings_and_files_at_startup(tmp_path):
    with pytest.raises(ValidationError, match="llm_timeout must be a positive number"):
        srv.run_stdio(srv.GraphSettings(store="kuzu", llm_timeout="0"))
    with pytest.raises(ValidationError, match="cannot read"):
        srv.run_stdio(srv.GraphSettings(store="kuzu", prompts=str(tmp_path / "missing.json")))
    with pytest.raises(selfgraph.PromptTemplateError, match="missing required variable"):
        srv.run_stdio(
            srv.GraphSettings(store="kuzu", prompts='{"entities": {"system": "s", "user": "x", "version": "1"}}')
        )


def stdio_reply(proc, line: bytes) -> dict | None:
    """Send one JSON-RPC line to a stdio server and read its reply.

    @param proc (subprocess.Popen): the server process.
    @param line (bytes): the message, without the newline.
    @return (dict | None): the reply, or None when none comes within 30 seconds.
    """
    proc.stdin.write(line + b"\n")
    proc.stdin.flush()
    ready, _, _ = select.select([proc.stdout], [], [], 30)
    return json.loads(proc.stdout.readline()) if ready else None


@needs_mcp
def test_stdio_server_answers_a_request_holding_a_lone_surrogate_and_keeps_serving(tmp_path):
    source = os.path.dirname(os.path.dirname(selfgraph.__file__))
    command = [sys.executable, "-m", "selfgraph", "--store", "sqlite", "--uri", str(tmp_path / "g.sqlite"), "mcp"]
    env = {**os.environ, "PYTHONPATH": source}
    proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
    try:
        hello = {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}
        assert stdio_reply(
            proc, json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": hello}).encode()
        )
        proc.stdin.write(b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
        call = b'{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"find_entities","arguments":{"name":"a\\ud800b"}}}'
        reply = stdio_reply(proc, call)
        assert reply is not None and reply["id"] == 2
        assert reply["error"]["message"] == "request cannot contain unpaired surrogate characters"
        assert reply["error"]["data"]["code"] == "invalid_argument"
        proc.stdin.write(b'{"jsonrpc":"2.0","id":"x\\ud800","method":"tools/list"}\n')
        listed = stdio_reply(proc, b'{"jsonrpc":"2.0","id":3,"method":"tools/list"}')
        assert listed is not None and listed["id"] == 3 and listed["result"]["tools"]
    finally:
        proc.kill()
        proc.wait()


@needs_mcp
def test_graph_diff_tool_returns_structured_changes_and_validates_window(server):
    run(srv.insert_facts(AB_FACTS))
    result = run(server.call_tool("graph_diff", {"since": "2000-01-01", "until": "2099-01-01"}))
    assert [r["id"] for r in result.structured_content["relations_added"]] == ["relation:ab"]
    assert [e["id"] for e in result.structured_content["entities_created"]] == ["t:a", "t:b"]
    failure = tool_failure(server, "graph_diff", {"since": "2021-01-01", "until": "2020-01-01"})
    assert (failure["error"], failure["code"]) == ("until must be at or after since", "invalid_argument")


@needs_mcp
def test_retrieve_tool_sends_context_and_seed_ids_and_the_subgraph_only_on_request(server):
    run(srv.insert_facts(AB_FACTS))
    sdk = run(srv._state.graph.retrieve("A", budget_tokens=50))
    result = run(server.call_tool("retrieve", {"query": "A", "budget_tokens": 50}))
    assert json.loads(result.content[0].text) == result.structured_content
    keys = ["query", "strategy", "seeds", "context", "tiers", "context_tokens", "omitted_records"]
    assert list(result.structured_content) == keys
    assert result.structured_content["seeds"] == [
        {"id": s.id, "score": s.score, "matched": s.matched} for s in sdk.seeds
    ]
    assert result.structured_content["context"] == sdk.context
    diagram = run(server.call_tool("retrieve", {"query": "A", "budget_tokens": 50, "format": "mermaid"}))
    assert "diagram" in diagram.structured_content and "subgraph" not in diagram.structured_content
    full_diagram = run(
        server.call_tool("retrieve", {"query": "A", "budget_tokens": 50, "format": "mermaid", "include_subgraph": True})
    )
    assert "diagram" in full_diagram.structured_content and "subgraph" in full_diagram.structured_content
    near = run(server.call_tool("neighbors", {"entity_id": "t:a", "format": "mermaid"}))
    assert near.structured_content == {
        "diagram": neighbors_mermaid(run(srv._state.graph.neighbors("t:a"))),
        "truncated": False,
    }
    path = run(server.call_tool("find_path", {"from_id": "t:a", "to_id": "t:b", "format": "mermaid"}))
    assert path.structured_content == {
        "diagram": neighbors_mermaid(run(srv._state.graph.find_path("t:a", "t:b"))),
        "truncated": False,
    }
    full = run(server.call_tool("retrieve", {"query": "A", "budget_tokens": 50, "include_subgraph": True}))
    assert full.structured_content == srv.compact(srv.to_jsonable(sdk))
    assert [r["id"] for r in full.structured_content["subgraph"]["relations"]] == ["relation:ab"]


@needs_mcp
def test_graph_diff_tool_pages_by_default(server):
    people = [{"type": "Person", "name": f"P{i}"} for i in range(srv.DEFAULT_PAGE_LIMIT + 5)]
    run(srv.insert_facts({"entities": people}))
    for args in ({"since": "2000-01-01"}, {"since": "2000-01-01", "limit": None}):
        first = run(server.call_tool("graph_diff", args)).structured_content
        assert len(first["entities_created"]) == srv.DEFAULT_PAGE_LIMIT and first["next_cursor"]
    rest = run(server.call_tool("graph_diff", {"since": "2000-01-01", "cursor": first["next_cursor"]}))
    assert len(rest.structured_content["entities_created"]) == 5 and "next_cursor" not in rest.structured_content


def _people_at_missing_companies(count, prefix="p"):
    """Facts with count people, each working at a company the facts do not hold.

    @param count (int): the number of people.
    @param prefix (str): the start of each name.
    @return (dict): the facts.
    """
    people = [{"type": "Person", "name": f"{prefix}{i}"} for i in range(count)]
    works = [
        {"from_entity": f"person:{prefix}{i}", "type": "WORKS_AT", "to_entity": f"company:{prefix}-c{i}"}
        for i in range(count)
    ]
    return {"entities": people, "relations": works}


@needs_mcp
def test_insert_tools_send_ids_and_counts_unless_full_result(server):
    small = run(server.call_tool("insert_facts", {"facts": AB_FACTS})).structured_content
    assert (small["counts"], small["truncated"]) == (
        {"entities": 2, "relations": 1, "preferences": 0, "decisions": 0, "held": 0, "warnings": 0, "merges": 0},
        False,
    )
    assert (small["entities"], small["relations"]) == (["t:a", "t:b"], ["relation:ab"])
    assert "preferences" not in small and "source_diff" not in small
    count = srv.DEFAULT_PAGE_LIMIT + 5
    hinted = None
    for tool in ("insert_facts", "upsert_facts"):
        facts = _people_at_missing_companies(count, tool)
        args = {"facts": facts, "placeholders": True}
        lean = run(server.call_tool(tool, args))
        assert json.loads(lean.content[0].text) == lean.structured_content
        lean = lean.structured_content
        hinted = lean.get("warning_hints", hinted)
        full = run(server.call_tool(tool, {**args, "full_result": True})).structured_content
        assert "counts" not in full and "truncated" not in full
        assert lean["truncated"] is True
        for key in ("entities", "relations"):
            assert lean["counts"][key] == len(full[key]) >= count
            assert lean[key] == [r["id"] for r in full[key][: srv.DEFAULT_PAGE_LIMIT]]
        assert lean["counts"]["warnings"] == count and len(lean["warnings"]) == srv.DEFAULT_PAGE_LIMIT
        assert {w["code"] for w in lean["warnings"]} == {"placeholder_created"}
    assert hinted == {"placeholder_created": WARNING_HINTS["placeholder_created"]}


@needs_mcp
def test_insert_text_cuts_the_source_diff_and_counts_it(server):
    facts = _people_at_missing_companies(srv.DEFAULT_PAGE_LIMIT + 6)
    run(server.call_tool("insert_facts", {"facts": facts, "placeholders": True, "source_id": "staff"}))
    run(server.call_tool("insert_facts", {"facts": {"relations": facts["relations"][:1]}}))
    added = run(server.call_tool("insert_text", {"text": "staff list", "source_id": "staff", "facts": facts}))
    assert added.structured_content["counts"]["relations"] == srv.DEFAULT_PAGE_LIMIT + 6
    args = {"text": "nobody", "source_id": "staff", "replace_source": True, "facts": {"entities": []}}
    replaced = run(server.call_tool("insert_text", args)).structured_content
    assert replaced["counts"]["source_diff"] == {"kept": 0, "added": 0, "retired": srv.DEFAULT_PAGE_LIMIT + 5}
    assert len(replaced["source_diff"]["retired"]) == srv.DEFAULT_PAGE_LIMIT and replaced["truncated"] is True


@needs_mcp
def test_results_are_compact_json_without_null_or_empty_fields(server):
    run(server.call_tool("insert_facts", {"facts": AB_FACTS}))
    result = run(server.call_tool("get_entity", {"id": "t:a"}))
    text = result.content[0].text
    assert "\n" not in text and ": " not in text and "null" not in text and "[]" not in text and "{}" not in text
    assert result.structured_content == {"result": json.loads(text)}
    assert json.loads(text)["id"] == "t:a" and "aliases" not in json.loads(text)
    assert run(server.call_tool("get_entity", {"id": "t:zz"})).structured_content == {"result": None}
    if RUNS_CYPHER:
        ns = srv._state.graph.namespace
        query = {"query": "RETURN null AS x"}
        if not FULL_CYPHER:
            query = {"query": "MATCH (n:Entity) WHERE n.ns = $ns RETURN n.absent AS x LIMIT 1", "params": {"ns": ns}}
        cypher = run(server.call_tool("run_cypher", query))
        assert cypher.structured_content["rows"] == json.loads(cypher.content[0].text)["rows"] == [{"x": None}]
    value = {"a": None, "b": [], "c": {}, "d": {"e": None, "f": [{}]}, "g": [None, 0, False, ""], "h": {"i": {}}}
    assert srv.compact(value) == {"d": {"f": [{}]}, "g": [None, 0, False, ""]}


def test_insert_reply_keeps_one_warning_of_each_code():
    page = srv.DEFAULT_PAGE_LIMIT
    warnings = [{"code": "a", "message": str(i)} for i in range(page + 10)] + [{"code": "b", "message": "last"}]
    kept = srv.bounded_insert(
        {
            "entities": [],
            "relations": [],
            "preferences": [],
            "decisions": [],
            "warnings": warnings,
            "merges": [],
            "held": [{"kind": "relation", "quote": str(i)} for i in range(page + 4)],
            "source_diff": None,
        }
    )
    assert [h["quote"] for h in kept["held"]] == [str(i) for i in range(page)] and kept["counts"]["held"] == page + 4
    assert [w["message"] for w in kept["warnings"]] == [str(i) for i in range(page - 1)] + ["last"]
    assert (kept["counts"]["warnings"], kept["truncated"]) == (page + 11, True)
    many = [{"code": f"c{i}", "message": ""} for i in range(page + 3)]
    every_code = srv.bounded_insert({**kept, "warnings": many, "source_diff": None})
    assert (len(every_code["warnings"]), every_code["truncated"]) == (page + 3, False)
    assert srv.bounded_insert({**kept, "warnings": warnings}, full_result=True)["warnings"] == warnings


def test_proto_keys_are_rejected_by_mcp():
    with mcp_session(namespace="proto_mcp"):
        for fields in [{"properties": {"__proto__": "x"}}, {"external_ids": {"__proto__": "x"}}]:
            with pytest.raises(ValidationError, match="^property and external id keys cannot be '__proto__'$"):
                run(srv.create_entity("Ann", "Person", **fields))
        with pytest.raises(ValidationError, match="^property and external id keys cannot be '__proto__'$"):
            run(
                srv.insert_facts(
                    {"entities": [{"name": "Ann", "type": "Person", "properties": {"nested": [{"__proto__": "x"}]}}]}
                )
            )


@needs_mcp
def test_unexpected_tool_errors_come_back_coded_and_mask_credentials(monkeypatch):
    uri = "bolt://user:store-secret@db.example:7687"
    base_url = "https://proxy:llm-secret@llm.example/v1"
    monkeypatch.setattr(srv._state, "settings", srv.GraphSettings(store="neo4j", uri=uri, llm_base_url=base_url))

    async def insert_facts(**kwargs):
        raise RuntimeError(f"driver blew up talking to {uri} and {base_url}")

    error = run(srv._tool(insert_facts, set(), "all")()).structured_content
    assert (error["error_type"], error["code"]) == ("InternalError", "internal_error")
    assert "store-secret" not in error["error"] and "llm-secret" not in error["error"]
    assert "bolt://***@db.example:7687" in error["error"]
    assert "https://***@llm.example/v1" in error["error"]


@needs_mcp
def test_namespace_selection_is_scoped_to_each_client(monkeypatch):
    from types import SimpleNamespace

    from selfgraph.runtime import GraphSettings

    class Graph:
        def __init__(self, namespace="default"):
            self.namespace = namespace
            self.store = object()
            self._telemetry = SimpleNamespace(count_tool=lambda name: None)

        async def namespaces(self):
            return []

    class Client:
        pass

    monkeypatch.setattr(srv._state, "graph", Graph())
    monkeypatch.setattr(srv._state, "settings", GraphSettings(namespace="default"))
    monkeypatch.setattr(srv, "build_graph", lambda settings, store: Graph(settings.namespace))
    server = srv.build_server()
    first = SimpleNamespace(_request_context=SimpleNamespace(session=Client()))
    second = SimpleNamespace(_request_context=SimpleNamespace(session=Client()))

    async def exercise():
        await server.call_tool("use_namespace", {"namespace": "first"}, context=first)
        other = await server.call_tool("list_namespaces", {}, context=second)
        assert other.structured_content["active"] == "default"
        await server.call_tool("use_namespace", {"namespace": "second"}, context=second)
        for context, expected in ((first, "first"), (second, "second")):
            result = await server.call_tool("list_namespaces", {}, context=context)
            assert result.structured_content["active"] == expected
            selected = srv._client_graphs[context._request_context.session][0]
            assert selected._telemetry is srv._state.graph._telemetry
        assert srv._state.graph.namespace == "default"

    run(exercise())


@needs_mcp
def test_issue_1296_insert_text_skips_a_source_that_already_holds_the_text_unless_forced(server):
    args = {"text": "Acme Corp hired Jane Doe.", "source_id": "note"}
    assert run(server.call_tool("insert_text", args)).structured_content["counts"]["relations"]
    again = run(server.call_tool("insert_text", args)).structured_content
    assert again["counts"]["relations"] == 0 and [w["code"] for w in again["warnings"]] == ["source_unchanged"]
    forced = run(server.call_tool("insert_text", {**args, "force": True})).structured_content
    assert forced["counts"]["relations"]


def test_bulk_tools_update_and_delete_several_items():
    with mcp_session(prefix="bulk"):
        run(srv.insert_facts(AB_FACTS))
        updated = run(srv.update_entities([{"id": "t:a", "aliases": ["Ay"]}, {"id": "t:b", "aliases": ["Bee"]}]))
        assert [e["aliases"] for e in updated] == [["Ay"], ["Bee"]]
        relations = run(srv.update_relations([{"id": "relation:ab", "set_properties": {"since": 2020}}]))
        assert relations[0]["properties"]["since"] == 2020
        assert run(srv.delete_relations(["relation:ab"]))["deleted_relation_versions"] == 2
        assert run(srv.delete_entities(["t:a", "t:b", "t:zz"]))["deleted_entities"] == 2
    assert {"update_entities", "delete_entities", "update_relations", "delete_relations"} <= srv._ADMIN
