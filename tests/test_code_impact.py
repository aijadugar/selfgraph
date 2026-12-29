from pathlib import Path

import pytest
from helpers import cli, fresh_graph, kuzu_main, make_store, mcp_session, run, unique_ns

from selfgraph import Entity, NotFoundError, SyncSelfGraph, ValidationError
from selfgraph.code._languages import LANGUAGES, in_tests

FIXTURE = Path(__file__).parent / "fixtures" / "code"
CALLS = [
    ("a", "b", "CALLS"),
    ("b", "c", "CALLS"),
    ("c", "d", "CALLS"),
    ("d", "e", "CALLS"),
    ("e", "f", "CONSTRUCTS"),
    ("a", "c", "CALLS"),
    ("g", "a", "USES"),
]


def facts():
    return {
        "entities": [{"type": "Function", "name": n} for n in "abcdefg"],
        "relations": [
            {
                "id": f"relation:{a}{b}",
                "from_entity": f"function:{a}",
                "type": t,
                "to_entity": f"function:{b}",
                "event_time": "2026-01-01" if (a, b) == ("a", "c") else "2020-01-01",
            }
            for a, b, t in CALLS
        ],
    }


def graph():
    g = fresh_graph("impact")
    run(g.insert.facts(facts()))
    return g


def reached(result):
    return [(r.entity.id, r.distance, r.via.id) for r in result.reached]


def test_impact_follows_calls_past_four_hops_both_ways():
    g = graph()
    callers = run(g.code.impact("Function:F"))
    assert callers.start.id == "function:f"
    assert reached(callers) == [
        ("function:e", 1, "relation:ef"),
        ("function:d", 2, "relation:de"),
        ("function:c", 3, "relation:cd"),
        ("function:a", 4, "relation:ac"),
        ("function:b", 4, "relation:bc"),
    ]
    assert callers.truncated is False
    callees = run(g.code.impact("function:a", direction="out"))
    assert reached(callees) == [
        ("function:b", 1, "relation:ab"),
        ("function:c", 1, "relation:ac"),
        ("function:d", 2, "relation:cd"),
        ("function:e", 3, "relation:de"),
        ("function:f", 4, "relation:ef"),
    ]


def test_impact_types_depth_limit_and_as_of():
    g = graph()
    assert reached(run(g.code.impact("function:c", types=["uses", "calls"]))) == [
        ("function:a", 1, "relation:ac"),
        ("function:b", 1, "relation:bc"),
        ("function:g", 2, "relation:ga"),
    ]
    assert [r[0] for r in reached(run(g.code.impact("function:a", direction="out", max_depth=2)))] == [
        "function:b",
        "function:c",
        "function:d",
    ]
    cut = run(g.code.impact("function:a", direction="out", limit=3))
    assert ([r[0] for r in reached(cut)], cut.truncated) == (["function:b", "function:c", "function:d"], True)
    then = run(g.code.impact("function:a", direction="out", as_of="2025-01-01"))
    assert reached(then)[:2] == [("function:b", 1, "relation:ab"), ("function:c", 2, "relation:bc")]


def test_impact_rejects_bad_arguments():
    g = graph()
    with pytest.raises(NotFoundError):
        run(g.code.impact("function:zed"))
    for call, message in (
        (g.code.impact("function:a", direction="both"), "direction must be one of in, out, got 'both'"),
        (g.code.impact("function:a", max_depth=0), "max_depth must be >= 1, got 0"),
        (g.code.impact("function:a", limit=0), "limit must be >= 1, got 0"),
        (g.code.impact("function:a", types=[]), "types must name at least one relation type"),
    ):
        with pytest.raises(ValidationError, match=message):
            run(call)


def test_impact_on_an_indexed_codebase():
    pytest.importorskip(LANGUAGES["python"]["grammar"]["module"])
    g = fresh_graph("impact-code")
    run(g.code.index(str(FIXTURE), languages=["python"]))
    callers = run(g.code.impact("function:app/models.py:format_name"))
    assert reached(callers)[2][:2] == ("method:app/main.py:service.run", 2)
    assert {r[0] for r in reached(callers)} == {
        "function:app/main.py:main",
        "method:app/models.py:user.greet",
        "method:app/main.py:service.run",
    }


def test_cli_impact_prints_short_entities_and_one_page_unless_full_result(capsys):
    g = fresh_graph("impact-bounded")
    callers = [{"type": "Function", "name": f"f{i:02}", "properties": {"path": "m.py", "line": i}} for i in range(60)]
    calls = [{"from_entity": f"function:f{i:02}", "type": "CALLS", "to_entity": "function:x"} for i in range(60)]
    run(g.insert.facts({"entities": [{"type": "Function", "name": "x"}, *callers], "relations": calls}))
    out = cli(g, ["code", "impact", "function:x"], capsys)
    assert (len(out["reached"]), out["counts"], out["truncated"]) == (50, {"reached": 60, "notices": 0}, True)
    first = out["reached"][0]
    assert first["entity"] == {"id": "function:f00", "name": "f00", "type": "Function", "path": "m.py", "line": 0}
    assert (first["distance"], set(first["via"])) == (1, {"id", "type"})
    assert out["start"] == {"id": "function:x", "name": "x", "type": "Function", "path": None, "line": None}
    full = cli(g, ["code", "impact", "function:x", "--full-result"], capsys)
    assert (len(full["reached"]), full["truncated"], "counts" in full) == (60, False, False)
    assert full["reached"][0]["via"]["to_entity"] == "function:x"


def test_impact_says_when_its_start_is_a_file_not_code_gone_or_has_unresolved_calls_named_like_it(tmp_path):
    for language in ("python", "lua"):
        pytest.importorskip(LANGUAGES[language]["grammar"]["module"])
    a = "def used():\n    pass\n\n\ndef go(service):\n    used()\n    service.save()\n"
    (tmp_path / "a.py").write_text("def unused():\n    pass\n\n\n" + a)
    (tmp_path / "b.py").write_text("class Store:\n    def save(self):\n        pass\n")
    (tmp_path / "C.py").write_text("def lost():\n    pass\n")
    (tmp_path / "d.lua").write_text("local M = {}\nfunction M:save() end\n")
    g = fresh_graph("impact-notices")
    run(g.code.index(str(tmp_path)))
    run(g.entities.create("Bob", "Person"))
    run(g.entities.create("lone", "Function"))
    (tmp_path / "a.py").write_text(a)
    (tmp_path / "C.py").unlink()
    (tmp_path / "d.lua").write_text("local M = {}\n")
    run(g.code.index(str(tmp_path)))

    def notices(eid, **options):
        return [(n.path, n.code, n.message) for n in run(g.code.impact(eid, **options)).notices]

    save = "'method:b.py:store.save'"
    assert notices("method:b.py:store.save") == [
        (
            "b.py",
            "unresolved_calls",
            f"1 call named 'save' could not be resolved, so it may also reach {save}; impact does not follow them",
        )
    ]
    assert notices("method:b.py:store.save", direction="out") == notices("function:a.py:used") == []
    assert notices("function:a.py:unused") == [
        (
            "a.py",
            "not_in_code",
            "'function:a.py:unused' is no longer in the code: the last index of a.py does not declare it",
        )
    ]
    assert notices("function:c.py:lost") == [
        (
            "C.py",
            "not_in_code",
            "'function:c.py:lost' is no longer in the code: the last index of C.py does not declare it",
        )
    ]
    [(path, code, _)] = notices("function:d.lua:m:save")
    assert (path, code) == ("d.lua", "not_in_code")
    assert notices("function:lone") == []
    assert notices("file:a.py") == [
        (
            "a.py",
            "file_start",
            "'file:a.py' is a file, and impact found no calls to follow from it; add IMPORTS to "
            "the relation types, or start from a declaration in it",
        )
    ]
    assert notices("person:bob") == [
        (
            "",
            "not_code",
            "'person:bob' is a Person, not a declaration or a file, so impact found no calls to follow from it",
        )
    ]


def test_impact_counts_unresolved_calls_beside_resolved_ones_and_with_type_arguments(tmp_path):
    for language in ("python", "rust", "cpp"):
        pytest.importorskip(LANGUAGES[language]["grammar"]["module"])
    files = {
        "a.py": (
            "from b import persist as save\n\n\ndef used():\n    pass\n\n\ndef go(service):\n"
            "    used(); service.save(); service.save()\n    save()\n    save(service.save())\n"
        ),
        "b.py": "def persist(x=None):\n    pass\n\n\nclass Store:\n    def save(self):\n        pass\n",
        "c.rs": "fn go(s: X) { s.save::<u8>(); save::<fn(u8) -> Vec<u8>>(); s.saved::<u8>(); s.load::<save>(); }\n",
        "d.cpp": "void go(X x, X* p) { x.save<int>(); p->save<A::B>(); ns::save<std::vector<int>>(1); }\n",
    }
    for name, text in files.items():
        (tmp_path / name).write_text(text, "utf-8")
    g = fresh_graph("impact-unresolved")
    calls = run(g.code.index(str(tmp_path))).totals.calls
    assert calls == {"resolved": 3, "unresolved": 10}
    (notice,) = run(g.code.impact("method:b.py:store.save")).notices
    assert (notice.code, notice.message.split(" could")[0]) == ("unresolved_calls", "8 calls named 'save'")
    assert run(g.code.impact("function:a.py:used")).notices == []


def test_impact_from_the_sync_client_cli_and_mcp(capsys, tmp_path):
    with SyncSelfGraph(make_store(), namespace=unique_ns("impact-sync")) as s:
        s.insert.facts(facts())
        assert [r.entity.id for r in s.code.impact("function:b", direction="out").reached][:1] == ["function:c"]
    g = graph()
    out = cli(g, ["code", "impact", "function:a", "--out", "--depth", "1"], capsys)
    assert [(r["entity"]["id"], r["via"]["id"]) for r in out["reached"]] == [
        ("function:b", "relation:ab"),
        ("function:c", "relation:ac"),
    ]
    assert kuzu_main(tmp_path, "code", "impact", "function:a", "--depth", "0") == 2
    assert "max_depth must be >= 1, got 0" in capsys.readouterr().err
    with mcp_session("impact-mcp") as srv:
        run(srv.insert_facts(facts()))
        result = run(srv.code_impact("function:c", max_depth=1))
        assert [r["entity"]["id"] for r in result["reached"]] == ["function:a", "function:b"]
        assert srv._annotations("code_impact") == {"readOnlyHint": True, "openWorldHint": False}


CONSTRUCTED = {
    "svc.py": (
        "class Repo:\n    def get(self):\n        return 1\n\n\nclass Service:\n    def __init__(self):\n"
        "        self.repo = Repo()\n\n    def run(self):\n        return self.repo.get()\n\n\n"
        "def handler():\n    s = Service()\n    return s.run()\n"
    ),
    "Svc.java": (
        "class Repo {\n    int get() { return 1; }\n}\n\nclass Service {\n    Repo repo;\n"
        "    Service() { this.repo = new Repo(); }\n    int run() { return repo.get(); }\n}\n\n"
        "class Main {\n    static int handler() {\n        Service s = new Service();\n        return s.run();\n    }\n}\n"
    ),
}


@pytest.mark.parametrize(
    ("path", "language", "handler", "ctor", "service", "repo"),
    [
        (
            "svc.py",
            "python",
            "function:svc.py:handler",
            "method:svc.py:service.__init__",
            "class:svc.py:service",
            "class:svc.py:repo",
        ),
        (
            "Svc.java",
            "java",
            "method:svc.java:main.handler",
            "method:svc.java:service.service",
            "class:svc.java:service",
            "class:svc.java:repo",
        ),
    ],
)
def test_impact_walks_from_a_constructed_class_into_its_constructor(
    tmp_path, path, language, handler, ctor, service, repo
):
    pytest.importorskip(LANGUAGES[language]["grammar"]["module"])
    (tmp_path / path).write_text(CONSTRUCTED[path])
    g = fresh_graph("impact-ctor")
    run(g.code.index(str(tmp_path), languages=[language]))
    callees = [(r.entity.id, r.distance, r.via.type) for r in run(g.code.impact(handler, direction="out")).reached]
    assert (ctor, 2, "CONTAINS") in callees
    assert (repo, 3, "CONSTRUCTS") in callees
    callers = [(r.entity.id, r.distance, r.via.type) for r in run(g.code.impact(ctor)).reached]
    assert callers == [(service, 1, "CONTAINS"), (handler, 2, "CONSTRUCTS")]
    assert run(g.code.impact(ctor, types=["CALLS"])).reached == []


INHERITED = {
    "app.py": (
        "class Base:\n"
        "    def __init__(self):\n"
        "        self.x = 1\n"
        "\n"
        "\n"
        "class Mid(Base):\n"
        "    pass\n"
        "\n"
        "\n"
        "class Leaf(Mid):\n"
        "    pass\n"
        "\n"
        "\n"
        "class Own(Base):\n"
        "    def __init__(self):\n"
        "        self.y = 2\n"
        "\n"
        "\n"
        "def get_leaf():\n"
        "    return Leaf()\n"
        "\n"
        "\n"
        "def get_own():\n"
        "    return Own()\n"
    ),
    "app.ts": (
        "class Base {\n"
        "  constructor(readonly x = 1) {}\n"
        "}\n"
        "class Leaf extends Base {}\n"
        "class Own extends Base {\n"
        "  y: number;\n"
        "  constructor() {\n"
        "    this.y = 2;\n"
        "  }\n"
        "}\n"
        "export function getLeaf() {\n"
        "  return new Leaf();\n"
        "}\n"
        "export function getOwn() {\n"
        "  return new Own();\n"
        "}\n"
    ),
}


def test_impact_walks_between_a_base_constructor_and_the_subclasses_that_inherit_it(tmp_path):
    pytest.importorskip(LANGUAGES["python"]["grammar"]["module"])
    pytest.importorskip(LANGUAGES["typescript"]["grammar"]["module"])
    for path, text in INHERITED.items():
        (tmp_path / path).write_text(text)
    g = fresh_graph("impact-inherit")
    run(g.code.index(str(tmp_path), languages=["python", "typescript"]))

    def walked(result):
        return [(r.entity.id, r.distance, r.via.type) for r in result.reached]

    inherited = [
        ("class:app.py:mid", 1, "EXTENDS"),
        ("class:app.py:leaf", 2, "EXTENDS"),
        ("function:app.py:get_leaf", 3, "CONSTRUCTS"),
    ]
    assert walked(run(g.code.impact("method:app.py:base.__init__"))) == [
        ("class:app.py:base", 1, "CONTAINS"),
        *((eid, distance + 1, via) for eid, distance, via in inherited),
    ]
    assert walked(run(g.code.change_impact({"app.py": [[1, 1], [3, 3]]}))) == inherited
    assert walked(run(g.code.impact("function:app.py:get_leaf", direction="out"))) == [
        ("class:app.py:leaf", 1, "CONSTRUCTS"),
        ("class:app.py:mid", 2, "EXTENDS"),
        ("class:app.py:base", 3, "EXTENDS"),
        ("method:app.py:base.__init__", 4, "CONTAINS"),
    ]
    assert walked(run(g.code.impact("function:app.py:get_own", direction="out"))) == [
        ("class:app.py:own", 1, "CONSTRUCTS"),
        ("method:app.py:own.__init__", 2, "CONTAINS"),
    ]
    assert walked(run(g.code.impact("method:app.ts:base.constructor"))) == [
        ("class:app.ts:base", 1, "CONTAINS"),
        ("class:app.ts:leaf", 2, "EXTENDS"),
        ("function:app.ts:getleaf", 3, "CONSTRUCTS"),
    ]


PASSED = {
    "app.py": (
        "import asyncio\nimport functools\n\n\ndef helper(x):\n    return x + 1\n\n\ndef direct():\n"
        "    return helper(1)\n\n\ndef by_map(xs):\n    return list(map(helper, xs))\n\n\n"
        "def by_partial():\n    return functools.partial(helper, 1)()\n\n\nasync def by_thread():\n"
        "    return await asyncio.to_thread(helper, 1)\n\n\ndef by_key(xs):\n    return sorted(xs, key=helper)\n"
        "\n\nalias = helper\n"
    ),
    "util.ts": (
        "export function helper(x: number): number {\n  return x + 1;\n}\n\n"
        "export function direct(): number {\n  return helper(1);\n}\n\n"
        "export function byMap(xs: number[]): number[] {\n  return xs.map(helper);\n}\n\n"
        "export function byThen(p: Promise<number>): Promise<number> {\n  return p.then(helper);\n}\n\n"
        "export function byTimer(): void {\n  setTimeout(helper, 10, 1);\n}\n\nmodule.exports = helper;\n"
    ),
}


def test_impact_reaches_callers_that_pass_a_function_as_a_value(tmp_path):
    pytest.importorskip(LANGUAGES["python"]["grammar"]["module"])
    pytest.importorskip(LANGUAGES["typescript"]["grammar"]["module"])
    for path, text in PASSED.items():
        (tmp_path / path).write_text(text)
    g = fresh_graph("impact-passed")
    run(g.code.index(str(tmp_path), languages=["python", "typescript"]))
    walked = [(r.entity.id, r.via.type) for r in run(g.code.impact("function:app.py:helper")).reached]
    assert sorted(walked) == [
        ("file:app.py", "REFERENCES"),
        ("function:app.py:by_key", "REFERENCES"),
        ("function:app.py:by_map", "REFERENCES"),
        ("function:app.py:by_partial", "REFERENCES"),
        ("function:app.py:by_thread", "REFERENCES"),
        ("function:app.py:direct", "CALLS"),
    ]
    walked = [(r.entity.id, r.via.type) for r in run(g.code.impact("function:util.ts:helper")).reached]
    assert sorted(walked) == [
        ("file:util.ts", "REFERENCES"),
        ("function:util.ts:bymap", "REFERENCES"),
        ("function:util.ts:bythen", "REFERENCES"),
        ("function:util.ts:bytimer", "REFERENCES"),
        ("function:util.ts:direct", "CALLS"),
    ]
    called = run(g.code.impact("function:util.ts:helper", types=["CALLS"])).reached
    assert [r.entity.id for r in called] == ["function:util.ts:direct"]


TESTED = {
    "src/stats.py": "def total(xs):\n    return sum(xs)\n\n\ndef avg(xs):\n    return total(xs) / len(xs)\n",
    "tests/test_stats.py": (
        "from src.stats import avg, total\n\n\ndef test_avg():\n    assert avg([1]) == 1\n\n\n"
        "def test_total():\n    assert total([1]) == 1\n"
    ),
}


def test_impact_lists_the_tests_that_reach_a_symbol_and_counts_only_them_toward_limit(tmp_path):
    pytest.importorskip(LANGUAGES["python"]["grammar"]["module"])
    for path, text in TESTED.items():
        (tmp_path / path).parent.mkdir(exist_ok=True)
        (tmp_path / path).write_text(text)
    g = fresh_graph("impact-tests")
    run(g.code.index(str(tmp_path), languages=["python"]))
    total = "function:src/stats.py:total"
    direct, transitive = (f"function:tests/test_stats.py:{name}" for name in ("test_total", "test_avg"))
    found = run(g.code.impact(total, tests=True))
    assert [(r.entity.id, r.distance) for r in found.reached] == [(direct, 1), (transitive, 2)]
    assert (found.start.id, found.truncated) == (total, False)
    cut = run(g.code.impact(total, tests=True, limit=1))
    assert ([r.entity.id for r in cut.reached], cut.truncated) == ([direct], True)
    changed = run(g.code.change_impact({"src/stats.py": [(2, 2)]}, tests=True))
    assert ([e.id for e in changed.changed], changed.reached) == ([total], found.reached)
    with pytest.raises(ValidationError, match="tests must be a boolean, got str") as caught:
        run(g.code.impact(total, tests="yes"))
    assert caught.value.field == "tests"


@pytest.mark.parametrize(
    ("path", "language", "name", "expected"),
    [
        ("tests/helpers.py", "python", "graph", True),
        ("app/tests.py", "python", "check", True),
        ("pkg/stats_test.go", "go", "TestAvg", True),
        ("web/stats.spec.ts", "typescript", "web/stats.spec.ts", True),
        ("app/src/commonTest/kotlin/Stats.kt", "kotlin", "Stats.avg", True),
        ("App.Tests/Stats.cs", "c_sharp", "Stats.Avg", True),
        ("src/ATest.java", "java", "ATest.works", True),
        ("spec/stats_spec.rb", "ruby", "avg", True),
        ("src/lib.rs", "rust", "tests.adds", True),
        ("src/lib.rs", "rust", "latest.adds", False),
        ("src/lib.py", "python", "tests.adds", False),
        ("src/latest.py", "python", "avg", False),
        ("src/Contest.java", "java", "Contest.run", False),
        ("api/openapi_spec.py", "python", "load", False),
    ],
)
def test_test_code_is_told_by_path_or_rust_module(path, language, name, expected):
    props = {"path": path, "language": language}
    entity = Entity.model_construct(id="function:x", type="Function", name=name, properties=props)
    assert in_tests(entity) is expected
