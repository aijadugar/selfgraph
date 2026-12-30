import inspect

import pytest
from helpers import KUZU, EmbeddedStore, make_store, rows_cypher, run, skip_without_cypher

from selfgraph import CypherStore, HydraDBStore, Neo4jStore, SelfGraph, StoreError, SyncSelfGraph
from selfgraph.errors import HINTS, ValidationError
from selfgraph.ids import _has_control, _has_surrogate, _unstorable


@pytest.mark.parametrize("value", ["false", 0, 1])
@pytest.mark.parametrize(
    ("schema", "field"),
    [
        ({"entities": [{"name": "T", "certified": None}]}, "entities[0].certified"),
        (
            {"entities": [{"name": "T", "properties": [{"name": "p", "required": None}]}]},
            "entities[0].properties[0].required",
        ),
        (
            {"entities": [{"name": "T", "definitions": [{"name": "d", "expression": "x", "certified": None}]}]},
            "entities[0].definitions[0].certified",
        ),
        ({"relations": [{"type": "R", "certified": None}]}, "relations[0].certified"),
    ],
)
def test_376_schema_rejects_coerced_booleans(schema, field, value):
    import copy

    schema = copy.deepcopy(schema)
    target = schema["entities"][0] if "entities" in schema else schema["relations"][0]
    if "properties" in target:
        target = target["properties"][0]
    if "definitions" in target:
        target = target["definitions"][0]
    target[field.rsplit(".", 1)[1]] = value
    store = make_store()
    try:
        run(store.initialize())
        with pytest.raises(ValidationError) as exc:
            SelfGraph(store, schema=schema)
        assert (exc.value.code, exc.value.field, exc.value.hint) == (
            "invalid_argument",
            field,
            HINTS["invalid_argument"],
        )
        assert str(exc.value) == f"invalid schema: {field}: expected boolean"
    finally:
        run(store.close())


@pytest.mark.parametrize("offset", ["start_offset", "end_offset"])
@pytest.mark.parametrize("value", ["2", True, False])
def test_376_evidence_rejects_coerced_offsets(offset, value):
    with SyncSelfGraph(make_store()) as graph:
        field = f"relations[0].evidence[0].{offset}"
        with pytest.raises(ValidationError) as exc:
            graph.insert.facts(
                {
                    "entities": [{"type": "T", "name": "a"}, {"type": "T", "name": "b"}],
                    "relations": [
                        {
                            "from_entity": "t:a",
                            "type": "R",
                            "to_entity": "t:b",
                            "evidence": [{"source_id": "s", offset: value}],
                        }
                    ],
                }
            )
        assert (exc.value.code, exc.value.field, exc.value.hint) == (
            "invalid_argument",
            field,
            HINTS["invalid_argument"],
        )
        assert str(exc.value) == f"invalid facts: {field}: expected number"


@pytest.mark.parametrize(
    ("call", "key", "message"),
    [
        (
            lambda g: SelfGraph(g.store, namespce="x"),
            "namespce",
            "unknown option 'namespce' for SelfGraph; did you mean 'namespace'?",
        ),
        (
            lambda g: g.retrieve("x", stratgy="bfs"),
            "stratgy",
            "unknown option 'stratgy' for retrieve; did you mean 'strategy'?",
        ),
        (
            lambda g: g.insert.facts({}, sourse_id="s"),
            "sourse_id",
            "unknown option 'sourse_id' for insert.facts; did you mean 'source_id'?",
        ),
        (
            lambda g: g.insert.text("x", source="notes"),
            "source",
            "unknown option 'source' for insert.text; did you mean 'source_id'?",
        ),
        (
            lambda g: g.entities.create("A", "T", evidence=[]),
            "evidence",
            "unknown option 'evidence' for entities.create (valid options: id, aliases, external_ids, properties)",
        ),
        (
            lambda g: g.entities.list(limt=5),
            "limt",
            "unknown option 'limt' for entities.list; did you mean 'limit'? (valid options: type, name, cursor, limit, placeholder)",
        ),
        (
            lambda g: g.maintenance.prune(apply=True),
            "apply",
            "unknown option 'apply' for maintenance.prune",
        ),
    ],
)
def test_399_unknown_options_are_coded(call, key, message):
    with SyncSelfGraph(make_store()) as graph:
        with pytest.raises(ValidationError) as exc:
            call(graph)
        assert (exc.value.code, exc.value.field, exc.value.hint) == ("unknown_key", key, HINTS["unknown_key"])
        assert str(exc.value) == message


@pytest.mark.parametrize(("key", "hint"), [("subject", "from_entity"), ("predicate", "type"), ("object", "to_entity")])
def test_1776_triple_keys_hint_relation_keys(key, hint):
    relation = {"from_entity": "t:a", "type": "R", "to_entity": "t:b"}
    relation[key] = relation.pop(hint)
    facts = {"entities": [{"type": "T", "name": "a"}, {"type": "T", "name": "b"}], "relations": [relation]}
    with SyncSelfGraph(make_store()) as graph, pytest.raises(ValidationError) as exc:
        graph.insert.facts(facts)
    assert (exc.value.code, exc.value.field) == ("unknown_key", f"relations[0].{key}")
    assert str(exc.value).startswith(f"unknown key {key!r} in facts.relations[0]; did you mean {hint!r}? (valid keys: ")


@pytest.mark.skipif(not KUZU, reason="KuzuStore option validation is backend specific")
def test_399_unknown_store_option_is_coded():
    with pytest.raises(ValidationError) as exc:
        EmbeddedStore(":memory:", max_db_sise=1)
    assert (exc.value.code, exc.value.field, exc.value.hint) == ("unknown_key", "max_db_sise", HINTS["unknown_key"])
    assert str(exc.value) == (
        f"unknown option 'max_db_sise' for {EmbeddedStore.__name__}; did you mean 'max_db_size'? "
        "(valid options: buffer_pool_size, max_db_size, compression, read_only, busy_timeout)"
    )


@pytest.mark.parametrize("store_cls", [CypherStore, Neo4jStore, HydraDBStore])
def test_398_unknown_bolt_store_option_is_coded(store_cls):
    with pytest.raises(ValidationError) as exc:
        store_cls("bolt://h:1", max_connection_pool_sze=1)
    assert (exc.value.code, exc.value.field, exc.value.hint) == (
        "unknown_key",
        "max_connection_pool_sze",
        HINTS["unknown_key"],
    )
    assert str(exc.value) == (
        f"unknown option 'max_connection_pool_sze' for {store_cls.__name__}; did you mean 'max_connection_pool_size'?"
    )


_ARGS = {"id": "decision:x", "by": "x"}


def _public_calls():
    """List every public method of the client and its resources that takes an argument, with its required arguments.

    @return (list): (resource or None, method name, positional args, keyword args) per method.
    """
    from selfgraph.code._index import Code
    from selfgraph.insert import Insert
    from selfgraph.resources import Decisions, Entities, Maintenance, Preferences, Relations

    owners = [
        (None, SelfGraph),
        ("entities", Entities),
        ("relations", Relations),
        ("preferences", Preferences),
        ("decisions", Decisions),
        ("maintenance", Maintenance),
        ("insert", Insert),
        ("code", Code),
    ]
    calls = []
    for owner, cls in owners:
        for name, fn in sorted(vars(cls).items()):
            if name.startswith("_") or not inspect.isfunction(fn):
                continue
            params = list(inspect.signature(fn).parameters.values())[1:]
            if not params:
                continue
            required = [p for p in params if p.default is p.empty and p.kind not in (p.VAR_KEYWORD, p.VAR_POSITIONAL)]
            args = [_ARGS.get(p.name, "x") for p in required if p.kind is not p.KEYWORD_ONLY]
            kwargs = {p.name: _ARGS.get(p.name, "x") for p in required if p.kind is p.KEYWORD_ONLY}
            calls.append((owner, name, args, kwargs))
    return calls


def test_unknown_option_is_coded_on_every_public_method():
    wrong = {}
    with SyncSelfGraph(make_store()) as graph:
        for owner, name, args, kwargs in _public_calls():
            method = getattr(graph if owner is None else getattr(graph, owner), name)
            try:
                result = method(*args, **kwargs, bogus_option=1)
                if inspect.isgenerator(result):
                    next(result)
            except (ValidationError, TypeError) as exc:
                got = (getattr(exc, "code", None) or str(exc), getattr(exc, "field", None), getattr(exc, "hint", None))
            else:
                got = ("no error", None, None)
            if got != ("unknown_key", "bogus_option", HINTS["unknown_key"]):
                wrong[f"{owner or 'graph'}.{name}"] = got
    assert wrong == {}


def test_public_methods_can_be_tools_without_an_options_argument():
    from mcp.server.mcpserver import MCPServer

    def shown(graph):
        return [
            f"{owner or 'graph'}.{name}"
            for owner, name, _, _ in _public_calls()
            if "options"
            in inspect.signature(getattr(graph if owner is None else getattr(graph, owner), name)).parameters
        ]

    async def scenario():
        async with SelfGraph(make_store()) as graph:
            assert shown(graph) == []
            server = MCPServer("t")
            server.add_tool(graph.retrieve)
            server.add_tool(graph.entities.find)
            await server.call_tool("retrieve", {"query": "Ann"})
            await server.call_tool("find", {"name": "Ann"})
            with pytest.raises(ValidationError, match="did you mean 'depth'"):
                await graph.retrieve("Ann", dpth=2)

    run(scenario())
    with SyncSelfGraph(make_store()) as sync:
        assert shown(sync) == []


@pytest.mark.parametrize(
    ("call", "message"),
    [
        (
            lambda g: g.search("x", kind=["entity"]),
            "unknown option 'kind' for search; did you mean 'kinds'?",
        ),
        (
            lambda g: g.run_cypher("RETURN 1", timeot=1),
            "unknown option 'timeot' for run_cypher; did you mean 'timeout'? (valid options: timeout, max_rows)",
        ),
        (
            lambda g: g.diff("2020-01-01", entty="a:b"),
            "unknown option 'entty' for diff; did you mean 'entity'? (valid options: entity, cursor, limit)",
        ),
        (
            lambda g: g.entities.get("a:b", valid_from="2020-01-01"),
            "unknown option 'valid_from' for entities.get (valid options: as_of, known_at)",
        ),
        (lambda g: g.relations.delete_many([], dry_run=True), "unknown option 'dry_run' for relations.deleteMany"),
        (
            lambda g: g.import_snapshot([], replce=True),
            "unknown option 'replce' for import_snapshot; did you mean 'replace'? (valid options: replace)",
        ),
    ],
    ids=["search", "run_cypher", "diff", "entities.get", "relations.deleteMany", "import_snapshot"],
)
def test_unknown_option_names_the_method_like_typescript(call, message):
    with SyncSelfGraph(make_store()) as graph:
        with pytest.raises(ValidationError) as exc:
            call(graph)
        assert str(exc.value) == message


@pytest.mark.parametrize(("value", "rendered"), [(10**400, "inf"), (-(10**400), "-inf"), (2.0, "2")])
def test_330_range_errors_render_numbers_like_typescript(value, rendered):
    with SyncSelfGraph(make_store()) as graph:
        a = graph.entities.create("a", "T")
        b = graph.entities.create("b", "T")
        with pytest.raises(ValidationError) as exc:
            graph.preferences.create(a.id, "k", b.id, strength=value)
        assert str(exc.value) == f"preference strength must be between 0 and 1, got {rendered}"


_CHAR_CASES = [
    ("", False, False, False),
    ("plain id", False, False, False),
    ("\x00", True, False, True),
    ("a\x00b", True, False, True),
    ("\t", True, False, False),
    ("line\nbreak", True, False, False),
    ("\x1f", True, False, False),
    ("\x20", False, False, False),
    ("\x7e", False, False, False),
    ("\x7f", True, False, False),
    ("\x85", True, False, False),
    ("\x9f", True, False, False),
    ("\xa0", False, False, False),
    ("\u2028\u2029", False, False, False),
    ("\u200b\ufeff", False, False, False),
    ("\ud7ff", False, False, False),
    ("\ud800", True, True, True),
    ("x\udbff", True, True, True),
    ("\udc00y", True, True, True),
    ("\udfff", True, True, True),
    ("\ue000", False, False, False),
    ("\ufffd\uffff", False, False, False),
    ("\U0001f600", False, False, False),
    ("\U0010ffff", False, False, False),
    ("caf\u00e9 \u65e5\u672c", False, False, False),
    ("ok" * 500 + "\x85", True, False, False),
]


@pytest.mark.parametrize(("text", "control", "surrogate", "unstorable"), _CHAR_CASES)
def test_866_character_checks_keep_their_verdicts(text, control, surrogate, unstorable):
    assert (_has_control(text), _has_surrogate(text), _unstorable(text)) == (control, surrogate, unstorable)


def test_866_character_checks_match_code_point_ranges():
    for cp in range(0x110000):
        ch = chr(cp)
        assert _has_control(ch) is (cp < 0x20 or 0x7F <= cp <= 0x9F or 0xD800 <= cp <= 0xDFFF), hex(cp)
        assert _has_surrogate(ch) is (0xD800 <= cp <= 0xDFFF), hex(cp)
        assert _unstorable(ch) is (cp == 0 or 0xD800 <= cp <= 0xDFFF), hex(cp)


@pytest.mark.parametrize("name", ["a\x85b", "a\ud800b", "a\x7f"])
def test_866_entity_names_with_control_characters_are_rejected(name):
    with SyncSelfGraph(make_store()) as graph:
        with pytest.raises(ValidationError) as exc:
            graph.entities.create(name, "T")
        assert str(exc.value) == "entity name cannot contain control or surrogate characters"


def test_run_cypher_accepts_a_whole_float_row_cap_like_typescript():
    from selfgraph._cypher_guard import check_run_limits

    check_run_limits(1, 1.0)
    check_run_limits(1, 10)
    for bad in (True, False, 0, 0.0, 1.5, float("inf"), float("nan"), 2**53):
        with pytest.raises(ValidationError):
            check_run_limits(1, bad)


@skip_without_cypher
def test_run_cypher_accepts_a_whole_float_row_cap():
    store = make_store()
    run(store.initialize())
    graph = SelfGraph(store)
    assert len(run(graph.run_cypher(*rows_cypher(graph, 3, "n"), max_rows=3.0)).rows) == 3


@skip_without_cypher
def test_a_whole_float_row_cap_reports_an_integer_cap():
    from selfgraph._cypher_guard import cypher_rows_error

    assert str(cypher_rows_error(2.0)) == "run_cypher stopped the query at its max_rows cap of 2 rows"
    store = make_store()
    run(store.initialize())
    graph = SelfGraph(store)
    three = rows_cypher(graph, 3, "n")
    with pytest.raises(StoreError) as caught:
        run(graph.run_cypher(*three, max_rows=2.0))
    assert str(caught.value) == "run_cypher stopped the query at its max_rows cap of 2 rows"
    defaulted = SelfGraph(store, cypher_max_rows=2.0)
    assert type(defaulted._cypher_limits[1]) is int
    with pytest.raises(StoreError) as caught:
        run(defaulted.run_cypher(*three))
    assert str(caught.value) == "run_cypher stopped the query at its max_rows cap of 2 rows"
