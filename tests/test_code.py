import importlib
import os
import subprocess
import sys
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from helpers import fresh_graph, run

from selfgraph import CodeLimits, ValidationError
from selfgraph.code._parse import available

FIXTURE = Path(__file__).parent / "fixtures" / "code"
EXPECTED = {
    "class:app/main.py:service.config",
    "method:app/main.py:service.run",
    "function:app/models.py:format_name",
    "interface:web/index.ts:greeter",
    "method:web/index.ts:console.greet",
    "function:web/index.ts:shout",
    "function:web/view.tsx:render",
    "class:web/util.js:loader",
    "method:web/util.js:loader.read",
    "function:web/util.js:load",
}
BY_LANGUAGE = {
    "java": [
        "class:java/sample.java:sample",
        "method:java/sample.java:sample.run",
        "interface:java/sample.java:sample.inner",
    ],
    "go": ["struct:go/sample.go:store", "interface:go/sample.go:reader", "method:go/sample.go:store.read"],
    "rust": ["namespace:rust/lib.rs:store", "method:rust/lib.rs:store.store.new", "interface:rust/lib.rs:named"],
    "c": ["function:c/sample.c:add", "struct:c/sample.h:point"],
    "cpp": ["class:cpp/sample.cpp:shapes.circle", "method:cpp/sample.cpp:shapes.circle.scale"],
    "c_sharp": ["namespace:csharp/sample.cs:fixture", "method:csharp/sample.cs:fixture.sample.greet"],
    "kotlin": ["interface:kotlin/sample.kt:greeter", "method:kotlin/sample.kt:string.shout"],
    "ruby": ["namespace:ruby/sample.rb:fixture", "method:ruby/sample.rb:fixture.sample.build"],
    "php": ["namespace:php/sample.php:fixture", "method:php/sample.php:sample.format"],
    "bash": ["function:shell/run.sh:greet", "function:shell/run.sh:main"],
    "lua": ["function:lua/sample.lua:m.greet", "function:lua/sample.lua:helper"],
    "scala": ["class:scala/sample.scala:sample", "interface:scala/sample.scala:sample.named"],
    "elixir": ["namespace:elixir/sample.ex:fixture.sample", "function:elixir/sample.ex:fixture.sample.private_greet"],
    "solidity": ["class:solidity/sample.sol:sample", "method:solidity/sample.sol:sample.total"],
    "julia": ["namespace:julia/sample.jl:fixture", "struct:julia/sample.jl:fixture.counter"],
}
INSTALLED = [
    language for language in ("python", "typescript", "tsx", "javascript", *BY_LANGUAGE) if available(language)
]


def needs(*languages: str):
    """Skip a test when the grammar of one of its languages is missing.

    @param languages (str): the language ids the test reads.
    @return (MarkDecorator): the skip mark.
    """
    missing = [language for language in languages if language not in INSTALLED]
    return pytest.mark.skipif(bool(missing), reason=f"no grammar for {', '.join(missing)}")


def installed(**ids) -> set[str]:
    """Keep the expected ids of the languages whose grammar is installed.

    @param ids (str): an expected id per language id.
    @return (set[str]): the ids of installed languages.
    """
    return {value for language, value in ids.items() if language in INSTALLED}


def entity_ids(g) -> set[str]:
    """List the ids of every entity in a graph.

    @param g (SelfGraph): the graph.
    @return (set[str]): the entity ids.
    """

    async def collect():
        return {e.id async for e in g.entities.iterate()}

    return run(collect())


def relations(g, **filters) -> list:
    """List a graph's current relations.

    @param g (SelfGraph): the graph.
    @param filters (Any): the relations.iterate filters.
    @return (list[Relation]): the relations.
    """

    async def collect():
        return [r async for r in g.relations.iterate(**filters)]

    return run(collect())


@needs("julia")
def test_julia_definitions_macros_and_includes_are_read_and_resolved():
    g = fresh_graph("code-julia")
    run(g.code.index(str(FIXTURE)))
    assert {
        "type:julia/sample.jl:fixture.shape",
        "function:julia/sample.jl:fixture.scale",
        "function:julia/sample.jl:fixture.base.length",
        "function:julia/sample.jl:fixture.@twice",
    } <= entity_ids(g)
    calls = {r.to_entity for r in relations(g, type="CALL_SITE")}
    assert {"callsite:julia/sample.jl:base.@show", "callsite:julia/sample.jl:f"} <= calls
    assert not {"callsite:julia/sample.jl:scale", "callsite:julia/sample.jl:base.length"} & calls
    modules = {r.to_entity for r in relations(g, type="USES_MODULE")}
    assert {"module:julia:base.iterators", "module:julia:statistics", "module:julia:julia/helpers.jl"} <= modules
    (imported,) = relations(g, from_entity="file:julia/sample.jl", type="IMPORTS")
    assert imported.to_entity == "file:julia/helpers.jl"
    main = relations(g, from_entity="function:julia/sample.jl:fixture.main")
    assert {(r.type, r.to_entity) for r in main if r.type in ("CALLS", "CONSTRUCTS")} == {
        ("CONSTRUCTS", "struct:julia/sample.jl:fixture.circle"),
        ("CALLS", "function:julia/sample.jl:fixture.area"),
        ("CALLS", "function:julia/sample.jl:fixture.@twice"),
        ("CALLS", "function:julia/helpers.jl:shout"),
    }


def test_elixir_defs_php_members_and_ruby_scala_shell_imports_are_read():
    g = fresh_graph("code-languages-more")
    run(g.code.index(str(FIXTURE)))
    calls = {r.to_entity for r in relations(g, type="CALL_SITE")}
    if "php" in INSTALLED:
        assert {"callsite:php/sample.php:$this.format", "callsite:php/sample.php:bar.name"} <= calls
    if "elixir" in INSTALLED:
        assert not {"callsite:elixir/sample.ex:defmodule", "callsite:elixir/sample.ex:alias"} & calls
        (greet,) = relations(g, to_entity="callsite:elixir/sample.ex:greet", type="CALL_SITE")
        assert greet.properties["lines"] == [7]
    modules = {r.to_entity for r in relations(g, type="USES_MODULE")}
    assert (
        installed(
            ruby="module:ruby:ruby/helpers",
            scala="module:scala:scala.collection.mutable",
            bash="module:bash:shell/env.sh",
            elixir="module:elixir:fixture.helpers",
        )
        <= modules
    )


def test_java_go_rust_c_cpp_csharp_and_kotlin_yield_their_declarations():
    g = fresh_graph("code-languages")
    result = run(g.code.index(str(FIXTURE)))
    ids = entity_ids(g)
    assert {
        language: sorted(set(expected) - ids) for language, expected in BY_LANGUAGE.items() if language in INSTALLED
    } == {language: [] for language in BY_LANGUAGE if language in INSTALLED}
    assert {f.language for f in result.files} == set(INSTALLED)
    if "go" in INSTALLED:
        go = run(g.entities.get("method:go/sample.go:store.read"))
        assert go.name == "Store.Read" and go.properties["signature"] == "func (s *Store) Read() string {"
    calls = {r.to_entity for r in relations(g, type="CALL_SITE")}
    assert installed(java="callsite:java/sample.java:names.size", go="callsite:go/sample.go:store") <= calls
    modules = {r.to_entity for r in relations(g, type="USES_MODULE")}
    assert (
        installed(go="module:go:strings", c_sharp="module:c_sharp:system.collections.generic", c="module:c:c/sample.h")
        <= modules
    )


@needs("kotlin")
def test_kotlin_bodies_on_one_line_parse_and_keep_what_follows(tmp_path):
    (tmp_path / "Color.kt").write_text(
        "enum class Color { RED, GREEN; fun hex() = 1 }\nfun interface Click { fun on(x: Int): Int }\n"
        "class After { companion object { const val X = 1 } }\n",
        "utf-8",
    )
    g = fresh_graph("code-kotlin-one-line")
    result = run(g.code.index(str(tmp_path)))
    assert result.notices == []
    assert {
        "class:color.kt:color",
        "method:color.kt:color.hex",
        "interface:color.kt:click",
        "method:color.kt:click.on",
        "class:color.kt:after",
    } <= entity_ids(g)


@needs("kotlin")
def test_valid_kotlin_with_empty_lambdas_and_comments_in_braces_still_parses(tmp_path):
    (tmp_path / "Button.kt").write_text(
        "class Button(val onClick: (Int) -> Unit = { _ -> }) {\n    fun press() = onClick(1)\n}\n", "utf-8"
    )
    (tmp_path / "Noop.kt").write_text(
        "class A : B { override fun f() { /* no-op */ } }\nobject Noop : L { val cb = { _: Int -> } }\n"
        "class After { fun x() = 2 }\n",
        "utf-8",
    )
    g = fresh_graph("code-kotlin-lambda")
    assert run(g.code.index(str(tmp_path))).notices == []
    assert {
        "class:button.kt:button",
        "method:button.kt:button.press",
        "method:noop.kt:a.f",
        "class:noop.kt:noop",
        "method:noop.kt:after.x",
    } <= entity_ids(g)


def test_the_core_imports_without_the_code_extra():
    code = "import sys, selfgraph; selfgraph.CodeIndexResult; sys.exit('tree_sitter' in sys.modules)"
    assert subprocess.run([sys.executable, "-c", code]).returncode == 0


@needs("python", "typescript", "javascript")
def test_python_typescript_tsx_and_javascript_yield_their_declarations():
    g = fresh_graph("code")
    result = run(g.code.index(str(FIXTURE)))
    assert entity_ids(g) >= EXPECTED
    assert {f.status for f in result.files} == {"added"}
    main = run(g.entities.get("method:app/main.py:service.run"))
    assert main.type == "Method" and main.name == "Service.run" and main.aliases == ["run"]
    assert main.properties["line"] == 9 and main.properties["signature"] == "def run(self, user: User) -> str:"
    again = run(g.code.index(FIXTURE))
    assert {f.status for f in again.files} == {"unchanged"}
    assert all(f.source_diff is None for f in again.files)


@needs("python")
def test_ids_are_the_same_in_two_namespaces():
    first, second = fresh_graph("code-a"), fresh_graph("code-b")
    run(first.code.index(str(FIXTURE)))
    run(second.code.index(str(FIXTURE)))
    assert entity_ids(first) == entity_ids(second)
    assert {r.id for r in relations(first)} == {r.id for r in relations(second)}


@needs("python", "typescript")
def test_evidence_quotes_the_lines_it_cites():
    g = fresh_graph("code-evidence")
    run(g.code.index(str(FIXTURE)))
    for path, target in (
        ("app/main.py", "function:app/main.py:service.run.helper"),
        ("app/unicode.py", "function:app/unicode.py:after"),
        ("web/index.ts", "function:web/index.ts:start"),
    ):
        text = (FIXTURE / path).read_text("utf-8")
        entity = run(g.entities.get(target))
        (rel,) = relations(g, to_entity=target, type="CONTAINS")
        (ev,) = [e for e in run(g.relations.evidence(rel.id)).items if e.quote]
        assert ev.source_id == path
        assert text[ev.start_offset : ev.end_offset] == ev.quote
        assert text.count("\n", 0, ev.start_offset) + 1 == entity.properties["line"] == rel.properties["line"]
    (call,) = relations(g, to_entity="callsite:app/unicode.py:café", type="CALL_SITE")
    assert call.from_entity == "function:app/unicode.py:after" and call.properties["lines"] == [7]


CHAINS = {
    "web.js": 'fetch("/users", /* all */ { cache: "no-store" }).then((r) => r.json())\n'
    "fetch(url) // why\n  .then(done).catch(log)\nplain.go(1)\n",
    "A.java": "class A { void f() { a.b(1)/* c */.c(2).d(); new B(3).e(); } }",
    "a.rb": "user.name.upcase\nitems.map { |x| x + 1 }.join(',')\n",
}
CHAIN_IDS = [
    "callsite:a.java:a.b",
    "callsite:a.java:a.b().c",
    "callsite:a.java:a.b().c().d",
    "callsite:a.java:b",
    "callsite:a.java:new-b().e",
    "callsite:a.rb:items.map",
    "callsite:a.rb:items.map().join",
    "callsite:a.rb:user.name",
    "callsite:a.rb:user.name.upcase",
    "callsite:web.js:fetch",
    "callsite:web.js:fetch().then",
    "callsite:web.js:fetch().then#2",
    "callsite:web.js:fetch().then().catch",
    "callsite:web.js:plain.go",
    "callsite:web.js:r.json",
]


@needs("javascript", "java", "ruby")
def test_a_chained_call_is_named_without_the_arguments_and_comments_of_the_inner_calls(tmp_path):
    for name, text in CHAINS.items():
        (tmp_path / name).write_text(text, encoding="utf-8")
    g = fresh_graph("code-chains")
    run(g.code.index(str(tmp_path)))
    sites = {e.id: e.name for e in run(g.entities.list(type="CallSite", limit=50)).items}
    assert sorted(sites) == CHAIN_IDS
    assert sites["callsite:web.js:fetch().then#2"] == "fetch().then"
    (tmp_path / "web.js").write_text(CHAINS["web.js"].replace("no-store", "reload").replace("all", "some"), "utf-8")
    run(g.code.index(str(tmp_path)))
    assert sorted(e.id for e in run(g.entities.list(type="CallSite", limit=50)).items) == CHAIN_IDS


@needs("javascript", "ruby")
def test_an_edit_to_an_argument_or_comment_moves_no_chained_call_to_another_id(tmp_path):
    texts = {"a.js": "fetch(1).then(a);\nfetch(2).then(b);\n", "a.rb": "user.name.upcase\nuser.name.upcase\n"}
    edits = {"a.js": "fetch(1).then(a);\nfetch(1).then(b);\n", "a.rb": "user. # who\n  name.upcase\nuser.name.upcase\n"}
    g = fresh_graph("code-chain-edit")
    for files, ruby in ((texts, [1, 2]), (edits, [1, 3])):
        for name, text in files.items():
            (tmp_path / name).write_text(text, "utf-8")
        run(g.code.index(str(tmp_path)))
        lines = {r.to_entity: r.properties["lines"] for r in relations(g, type="CALL_SITE")}
        assert lines == {
            "callsite:a.js:fetch": [1, 2],
            "callsite:a.js:fetch().then": [1],
            "callsite:a.js:fetch().then#2": [2],
            "callsite:a.rb:user.name": ruby,
            "callsite:a.rb:user.name.upcase": ruby,
        }


@needs("python", "javascript")
def test_bad_files_are_skipped_or_noticed_with_reasons():
    g = fresh_graph("code-notices")
    result = run(g.code.index(str(FIXTURE)))
    assert {s.path: s.reason for s in result.skipped if s.reason != "grammar_missing"} == {
        "README.md": "unsupported",
        **({"data/blob.c": "binary"} if "c" in INSTALLED else {}),
        "data/latin1.py": "not_utf8",
        "swift/Sample.swift": "no_grammar",
        "web/app.min.js": "generated",
    }
    assert [(n.path, n.line, n.code) for n in result.notices] == [("broken/bad.py", 5, "syntax_error")]
    assert {
        "function:broken/bad.py:ok",
        "function:broken/bad.py:broken",
        *installed(c="function:c/sample.c:add"),
    } <= entity_ids(g)
    assert "app/keep.tmp.py" in {f.path for f in result.files} and result.ignored == 4


@needs("python")
def test_bounds_are_enforced_before_any_write():
    g = fresh_graph("code-bounds")
    for limits, message in (
        ({"files": 3}, "exceeds 3 source files"),
        ({"entities": 10}, "exceeds 10 entities"),
        (CodeLimits(relations=10), "exceeds 10 relations"),
    ):
        with pytest.raises(ValidationError, match=message):
            run(g.code.index(str(FIXTURE), limits=limits))
    assert entity_ids(g) == set()


@needs("python")
def test_several_roots_form_one_graph_with_prefixed_paths(tmp_path):
    first, second = tmp_path / "a" / "app", tmp_path / "b" / "tools"
    for root, name in ((first, "main"), (second, "cli")):
        root.mkdir(parents=True)
        (root / f"{name}.py").write_text(f"def {name}():\n    return 1\n", "utf-8")
    g = fresh_graph("code-roots")
    result = run(g.code.index([first, str(second)]))
    assert result.roots == [os.path.realpath(first), os.path.realpath(second)]
    assert [f.path for f in result.files] == ["app/main.py", "tools/cli.py"]
    assert {"function:app/main.py:main", "function:tools/cli.py:cli"} <= entity_ids(g)
    with pytest.raises(ValidationError, match="unknown language 'pyton'; did you mean 'python'"):
        run(g.code.index(first, languages=["pyton"]))
    with pytest.raises(ValidationError, match=r"unknown language 'cobol' \(valid languages: typescript, tsx, .*kotlin"):
        run(g.code.index(first, languages=["cobol"]))
    with pytest.raises(ValidationError, match="languages must be a list of strings, got str"):
        run(g.code.index(first, languages="python"))


@needs("python", "typescript")
def test_neighbors_and_find_path_walk_the_code_graph():
    g = fresh_graph("code-walk")
    run(g.code.index(str(FIXTURE)))
    near = run(g.neighbors("file:app/main.py", direction="out", depth=2))
    reached = {n.entity.id for n in near.neighbors}
    assert {"class:app/main.py:service", "method:app/main.py:service.run", "module:python:os"} <= reached
    path = run(g.find_path("file:app/main.py", "callsite:app/main.py:user.greet", direction="out"))
    assert path.found
    assert [step.relation.type for step in path.steps] == ["CONTAINS", "CONTAINS", "CALL_SITE"]
    modules = run(g.neighbors("file:web/index.ts", direction="out", types=["USES_MODULE"]))
    assert {n.entity.id for n in modules.neighbors} == {"module:javascript:web/view", "module:javascript:node:path"}


def test_code_parity_probe_fails_with_the_typescript_run_and_closes_a_graph_that_cannot_start(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts" / "probes"))
    probe = importlib.import_module("code_parity")

    def failed(command, env, **_):
        Path(env["CODE_PARITY_OUT"]).write_text('{"entities": [], "relations": []}')
        return subprocess.CompletedProcess(command, 1, "", "close failed")

    monkeypatch.setattr(probe.subprocess, "run", failed)
    with pytest.raises(SystemExit, match="the TypeScript side failed"):
        probe.run_typescript("folder")
    graph = AsyncMock()
    graph.initialize.side_effect = RuntimeError("no schema")
    monkeypatch.setattr(probe, "fresh_graph", lambda: graph)
    with pytest.raises(RuntimeError, match="no schema"):
        run(probe.run_python("folder"))
    graph.close.assert_awaited_once()
