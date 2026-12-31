import shutil
from pathlib import Path

import pytest
from helpers import fresh_graph, run

from selfgraph.code._languages import LANGUAGES as TABLE

pytest.importorskip("tree_sitter_python")
pytest.importorskip("tree_sitter_typescript")

RESOLVE = Path(__file__).parent / "fixtures" / "code-resolve"
SELF = Path(__file__).parent / "fixtures" / "code-self"
TYPES = Path(__file__).parent / "fixtures" / "code-types"
WRAPPED = Path(__file__).parent / "fixtures" / "code-wrapped"
NARROW = Path(__file__).parent / "fixtures" / "code-narrow"
CALLBACKS = Path(__file__).parent / "fixtures" / "code-callbacks"
CPP = Path(__file__).parent / "fixtures" / "code-cpp"
SCRIPTS = Path(__file__).parent / "fixtures" / "code-ruby-php"
GO = Path(__file__).parent / "fixtures" / "code-go"
GO_METHODS = Path(__file__).parent / "fixtures" / "code-go-methods"
RUST = Path(__file__).parent / "fixtures" / "code-rust"
JVM = Path(__file__).parent / "fixtures" / "code-jvm"
SCALA_CSHARP = Path(__file__).parent / "fixtures" / "code-scala-csharp"
NESTED = (
    "def helper():\n    return 1\n\n\ndef outer():\n    def helper():\n        return 2\n\n    return helper()\n\n\n"
    "def run(helper, service):\n    service.save()\n    return helper()\n"
)
TYPED = (
    "function helper(): number {\n  return 1;\n}\nclass Box {}\nexport function make(run: () => void): Box {\n"
    "  const inner = () => helper();\n  run();\n  inner();\n  return new Box();\n}\n"
)
RESOLVED = [
    ("CALLS", "method:py/basic/a.py:widget.run", "function:py/basic/a.py:helper"),
    ("CONSTRUCTS", "method:py/basic/a.py:service.__init__", "class:py/basic/a.py:widget"),
    ("CONSTRUCTS", "function:py/basic/main.py:main", "class:py/basic/a.py:widget"),
    ("CALLS", "function:py/basic/main.py:main", "function:py/basic/a.py:helper"),
    ("CALLS", "function:py/basic/main.py:nested", "function:py/basic/main.py:nested.helper"),
    ("IMPORTS", "file:py/basic/main.py", "file:py/basic/a.py"),
    ("IMPORTS", "file:py/basic/main.py", "file:py/basic/b/util.py"),
    ("CALLS", "function:py/pkg/user.py:main", "function:py/pkg/impl.py:run"),
    ("IMPORTS", "file:py/pkg/user.py", "file:py/pkg/db.py"),
    ("IMPORTS", "file:py/pkg/__init__.py", "file:py/pkg/impl.py"),
    ("IMPORTS", "file:ts/app.ts", "file:ts/lib/widget.ts"),
    ("IMPORTS", "file:ts/app.ts", "file:ts/lib/helpers.ts"),
    ("REEXPORTS", "file:ts/lib/index.ts", "file:ts/lib/widget.ts"),
    ("REEXPORTS", "file:ts/lib/index.ts", "file:ts/lib/helpers.ts"),
    ("CONSTRUCTS", "function:ts/app.ts:main", "class:ts/lib/widget.ts:widget"),
    ("CALLS", "function:ts/app.ts:main", "function:ts/lib/widget.ts:make"),
    ("CALLS", "function:js/main.js:total", "function:js/math.js:add"),
]
MEMBERS = [
    ("CALLS", "method:py/basic/a.py:widget.run", "method:py/basic/a.py:widget.render", "member"),
    ("CALLS", "function:py/basic/main.py:main", "function:py/basic/b/util.py:tweak", "import"),
    ("CALLS", "function:py/pkg/user.py:main", "function:py/pkg/db.py:history", "import"),
    ("EXTENDS", "class:py/inherit/dog.py:dog", "class:py/inherit/base.py:animal", "import"),
    ("CALLS", "method:py/inherit/dog.py:dog.bark", "method:py/inherit/base.py:animal.speak", "member"),
    ("IMPLEMENTS", "class:ts/app.ts:service", "interface:ts/app.ts:runner", "scope"),
    ("CALLS", "function:ts/app.ts:main", "function:ts/lib/helpers.ts:helper", "import"),
    ("CALLS", "method:ts/lib/widget.ts:widget.run", "method:ts/lib/widget.ts:widget.render", "member"),
]
FLOWS = [
    ("method:py/basic/a.py:service.go", "method:py/basic/a.py:widget.run"),
    ("function:py/basic/main.py:main", "method:py/basic/a.py:widget.run"),
    ("function:py/basic/main.py:handle", "method:py/basic/a.py:widget.render"),
    ("function:py/flow/app.py:run", "method:py/flow/factory.py:engine.start"),
    ("method:py/flow/app.py:service.go", "method:py/flow/factory.py:engine.start"),
    ("function:py/flow/typed.py:narrow", "method:py/flow/typed.py:item.run"),
    ("method:ts/app.ts:service.run", "method:ts/lib/widget.ts:widget.run"),
    ("method:ts/app.ts:service.run", "method:ts/lib/widget.ts:widget.render"),
    ("function:ts/app.ts:main", "method:ts/lib/widget.ts:widget.run"),
    ("function:ts/app.ts:main", "method:ts/app.ts:service.run"),
]
AMBIGUOUS = (
    "class A:\n    def go(self):\n        return 1\n\n\nclass B:\n    def go(self):\n        return 2\n\n\n"
    "def pick(flag):\n    x = A()\n    if flag:\n        x = B()\n    return x.go()\n\n\n"
    "def alias():\n    f = pick\n    return f(True)\n"
)
JAVA = "class Base {\n  void ping() {}\n}\n\nclass Box extends Base {\n  void a() {\n    b();\n    ping();\n  }\n\n  void b() {}\n}\n"
SUPER = (
    "class A {\n  hi(): number {\n    return 1;\n  }\n}\n\nclass B extends A {\n  constructor() {\n    super();\n  }\n\n"
    "  hi(): number {\n    return super.hi() + this.hi();\n  }\n}\n"
)
HERITAGE = (
    "interface Store {\n  open(): void;\n  close(): void;\n}\n\nclass Base {\n  open(): void {}\n}\n\n"
    "class Disk extends Base implements Store {\n  open(): void {\n    super.open();\n  }\n\n"
    "  close(): void {\n    super.close();\n  }\n}\n\nclass Memory implements Store {\n  constructor() {\n"
    "    super();\n  }\n\n  open(): void {}\n\n  close(): void {}\n}\n"
)
STATIC_MEMBER = (
    'class Base {\n  static run(): string {\n    return "base";\n  }\n}\n\n'
    'class Worker extends Base {\n  run(): string {\n    return "worker";\n  }\n}\n\n'
    "export function use(): string {\n  const callback = Worker.run;\n  return callback();\n}\n"
)
SELF_COPY = (
    "function helper(): void {}\n\n"
    "export function use(): void {\n  let callback = helper;\n  callback = callback;\n  callback();\n}\n"
)
LANGUAGES = [
    ("CALLS", "function:ts/app.ts:main", "method:ts/lib/widget.ts:widget.render", "member"),
    ("CALLS", "method:py/inherit/dog.py:dog.__init__", "method:py/inherit/base.py:animal.__init__", "member"),
    ("IMPORTS", "file:ts/app.ts", "file:ts/lib/index.ts", "path"),
    ("IMPORTS", "file:go/app/b.go", "file:go/util/util.go", "path"),
    ("CALLS", "function:go/app/b.go:main", "function:go/app/a.go:helper", "scope"),
    ("CONSTRUCTS", "function:go/app/b.go:main", "struct:go/app/a.go:widget", "scope"),
    ("CALLS", "function:go/app/b.go:use", "method:go/app/a.go:widget.run", "member"),
    ("CALLS", "method:go/app/b.go:server.start", "method:go/util/util.go:store.save", "member"),
    ("CALLS", "method:go/app/b.go:server.listen", "function:go/util/util.go:newstore", "import"),
    ("CALLS", "function:rust/src/app.rs:main", "method:rust/src/widget.rs:widget.new", "import"),
    ("CALLS", "function:rust/src/app.rs:main", "function:rust/src/widget.rs:helper", "import"),
    ("CALLS", "method:rust/src/widget.rs:widget.draw", "method:rust/src/widget.rs:widget.helper", "member"),
    ("IMPLEMENTS", "struct:rust/src/widget.rs:widget", "interface:rust/src/widget.rs:draw", "scope"),
    ("EXTENDS", "class:java/app/service.java:service", "class:java/app/widget.java:widget", "scope"),
    ("CALLS", "method:java/app/service.java:service.go", "method:java/app/gadget.java:gadget.tick", "member"),
    ("EXTENDS", "class:ruby/dog.rb:dog", "class:ruby/animal.rb:animal", "scope"),
    ("CONSTRUCTS", "method:ruby/dog.rb:dog.make", "class:ruby/animal.rb:animal", "scope"),
    ("CALLS", "method:ruby/dog.rb:dog.bark", "method:ruby/animal.rb:animal.speak", "member"),
    ("CALLS", "method:kotlin/widget.kt:widget.run", "method:kotlin/widget.kt:widget.render", "member"),
    ("CALLS", "method:php/widget.php:widget.run", "method:php/widget.php:widget.render", "member"),
    ("CALLS", "method:cpp/kernel.cu:tensor.size", "method:cpp/kernel.cu:tensor.rows", "member"),
    ("IMPLEMENTS", "class:csharp/shapes.cs:shapes.square", "interface:csharp/shapes.cs:shapes.ishape", "scope"),
    ("CALLS", "method:csharp/shapes.cs:shapes.board.total", "method:csharp/shapes.cs:shapes.square.area", "member"),
]
ONE_DEFINITION = [
    (
        "ruby",
        "rb",
        "class Helper\nend\n",
        "def run\n  Helper.new\nend\n",
        "CONSTRUCTS method:one/b.rb:run class:one/a.rb:helper",
    ),
    (
        "c",
        "c",
        "int helper(void) { return 1; }\nstatic int hidden(void) { return 2; }\n",
        "int run(void) { return helper() + hidden(); }\n",
        "CALLS function:one/b.c:run function:one/a.c:helper",
    ),
    (
        "cpp",
        "cpp",
        "int helper() { return 1; }\nstatic int hidden() { return 2; }\n",
        "int run() { return helper() + hidden(); }\n",
        "CALLS function:one/b.cpp:run function:one/a.cpp:helper",
    ),
    (
        "php",
        "php",
        "<?php\nfunction helper() { return 1; }\n",
        "<?php\nfunction run() { return helper(); }\n",
        "CALLS function:one/b.php:run function:one/a.php:helper",
    ),
]
LUA = (
    "local M = {}\n\nfunction M.helper()\n  return 1\nend\n\nfunction M.twice()\n  return M.helper() * 2\nend\n\n"
    "function M:size()\n  return 2\nend\n\nreturn M\n"
)
REFUSED = [
    "function:py/basic/main.py:mystery",
    "function:py/basic/main.py:save_all",
    "function:py/basic/main.py:shadowed",
    "function:ts/app.ts:untyped",
]


SHADOWED = {
    "a.py": "def load(*args):\n    return args\n\n\ndef used():\n    return load()\n\n\n"
    "def inner_import():\n    from json import load\n\n    return load()\n\n\n"
    "def comprehension(xs):\n    return [load() for load in xs], {load: load(v) for load, v in xs}\n\n\n"
    "def variadic(*load):\n    return load()\n\n\ndef keywords(**load):\n    return load()\n\n\n"
    "def lambdas():\n    return lambda load: load()\n\n\n"
    "def matched(v):\n    match v:\n        case [load, *_]:\n            return load()\n\n\n"
    "def walrus(xs):\n    ys = [(load := x) for x in xs]\n    return load()\n\n\n"
    "def nested(xs):\n    ys = [{(load := x) for x in row} for row in xs]\n    return load()\n\n\n"
    "def in_lambda(xs):\n    pick = lambda: [(load := x) for x in xs]\n    return load()\n",
    "b.ts": "export function save() {}\nexport function used() {\n  save();\n}\n"
    "export function props({ save }: any) {\n  save();\n}\nexport function rest(...save: any[]) {\n  save();\n}\n"
    "export const single = save => save();\nexport function* yielded(save: any) {\n  save();\n}\n"
    "export function caught() {\n  try {\n  } catch (save) {\n    save();\n  }\n  save();\n}\n",
    "c.go": "package c\n\nfunc load() {}\n\nfunc used() { load() }\n\n"
    "func picked(v any) {\n\tswitch load := v.(type) {\n\tcase func():\n\t\tload()\n\t}\n}\n\nfunc received(c chan func()) {\n\tselect {\n\tcase load := <-c:\n\t\tload()\n\t}\n}\n"
    "\ntype Worker struct{}\n\nfunc (w Worker) Run() {}\n\nfunc assigned(c chan Worker) {\n\tvar w Worker\n\tselect {\n\tcase w = <-c:\n\t\tw.Run()\n\t}\n}\n",
    "d.rs": "fn load() {}\nfn used() { load(); }\nfn some(f: X) { if let Some(load) = f { load(); } }\n"
    "fn each(f: X) { while let Some(load) = f { load(); } }\nfn arm(f: X) { match f { Some(load) => load(), _ => {} } }\n"
    "fn closure() { let z = |load| load(); }\n",
}


def relations(g) -> list:
    """List a graph's current relations.

    @param g (SelfGraph): the graph.
    @return (list[Relation]): the relations.
    """

    async def collect():
        return [r async for r in g.relations.iterate()]

    return run(collect())


def resolved(g) -> set[str]:
    """List a graph's resolved relations as "TYPE from to resolution" lines.

    @param g (SelfGraph): the graph.
    @return (set[str]): the lines.
    """
    rows = relations(g)
    return {
        " ".join((r.type, r.from_entity, r.to_entity, r.properties["resolution"]))
        for r in rows
        if "resolution" in r.properties
    }


@pytest.mark.parametrize(("language", "ext", "definition", "caller", "edge"), ONE_DEFINITION)
def test_a_top_level_name_resolves_across_its_root_only_when_one_file_defines_it(
    tmp_path, language, ext, definition, caller, edge
):
    pytest.importorskip(f"tree_sitter_{language}")
    files = {"one/a": definition, "one/b": caller, "two/a": definition, "two/c": definition, "two/b": caller}
    for name, text in {**files, "app/b": caller}.items():
        (tmp_path / name).parent.mkdir(exist_ok=True)
        (tmp_path / f"{name}.{ext}").write_text(text, "utf-8")
    g = fresh_graph(f"code-one-definition-{language}")
    run(g.code.index([str(tmp_path / root) for root in ("one", "two", "app")]))
    assert resolved(g) == {edge + " scope"}


def test_go_rust_java_ruby_kotlin_php_cpp_and_csharp_calls_resolve_with_project_files():
    for grammar in ("go", "rust", "java", "ruby", "kotlin", "php", "cpp", "c_sharp"):
        pytest.importorskip(f"tree_sitter_{grammar}")
    g = fresh_graph("code-languages")
    run(g.code.index(str(RESOLVE)))
    lines = resolved(g)
    assert [e for e in LANGUAGES if " ".join(e) not in lines] == []
    assert not {line.rsplit(" ", 1)[0] for line in lines} & {
        "CALLS method:java/app/service.java:service.go method:java/app/widget.java:widget.tick",
        "CALLS function:rust/src/app.rs:main method:rust/src/widget.rs:widget.helper",
    }


def test_package_names_tsconfig_paths_and_lua_tables_resolve_across_files(tmp_path):
    pytest.importorskip("tree_sitter_lua")
    lib, app = tmp_path / "lib", tmp_path / "app"
    (lib / "src").mkdir(parents=True)
    (app / "ui").mkdir(parents=True)
    (lib / "package.json").write_text(
        '{"name": "@acme/web", "main": "dist/index.js", "source": "src/index.ts"}', "utf-8"
    )
    (lib / "src" / "index.ts").write_text("export function render(): number {\n  return 1;\n}\n", "utf-8")
    (app / "tsconfig.json").write_text(
        '{\n  // aliases\n  "compilerOptions": {"paths": {"@ui/*": ["ui/*"]},},\n}\n', "utf-8"
    )
    (app / "ui" / "button.ts").write_text("export function press(): number {\n  return 2;\n}\n", "utf-8")
    (app / "view.ts").write_text(
        'import { render } from "@acme/web";\nimport { press } from "@ui/button";\n\n'
        "export const view = () => render() + press();\n",
        "utf-8",
    )
    (app / "util.lua").write_text(LUA, "utf-8")
    (app / "main.lua").write_text('local util = require("util")\n\nreturn util.helper() + util.size()\n', "utf-8")
    g = fresh_graph("code-configs")
    run(g.code.index([str(app), str(lib)]))
    assert {
        "CALLS function:app/view.ts:view function:lib/src/index.ts:render import",
        "CALLS function:app/view.ts:view function:app/ui/button.ts:press import",
        "CALLS function:app/util.lua:m.twice function:app/util.lua:m.helper scope",
        "CALLS file:app/main.lua function:app/util.lua:m.helper import",
        "CALLS file:app/main.lua function:app/util.lua:m:size import",
    } <= resolved(g)


def test_a_package_root_imports_itself_by_name_and_a_directory_import_reaches_its_index():
    g = fresh_graph("code-self-package")
    run(g.code.index([str(SELF / "pkg"), str(SELF / "web")]))
    assert resolved(g) == {
        "IMPORTS file:pkg/main.py file:pkg/__init__.py path",
        "IMPORTS file:pkg/main.py file:pkg/cli/app.py path",
        "CONSTRUCTS function:pkg/main.py:go class:pkg/cli/app.py:app import",
        "CALLS function:pkg/main.py:go function:pkg/cli/app.py:helper import",
        "IMPORTS file:web/sub/use.ts file:web/index.ts path",
        "IMPORTS file:web/sub/use.ts file:web/sub/index.ts path",
        "IMPORTS file:web/sub/use.ts file:web/core.ts path",
        "CALLS function:web/sub/use.ts:go function:web/index.ts:hello import",
        "CALLS function:web/sub/use.ts:go function:web/sub/index.ts:local import",
        "CALLS function:web/sub/use.ts:go function:web/core.ts:ok import",
    }


def test_receivers_resolve_through_declared_types_attributes_aliases_and_call_results():
    g = fresh_graph("code-types")
    run(g.code.index(str(TYPES)))
    found = {
        (r.type, r.from_entity, r.to_entity): r.properties["lines"]
        for r in relations(g)
        if r.properties.get("resolution") == "member" or r.type in ("EXTENDS", "CONSTRUCTS")
    }
    assert found == {
        ("EXTENDS", "class:py/car.py:car", "class:py/engine.py:base"): [6],
        ("EXTENDS", "class:ts/app.ts:app", "class:ts/base.ts:base"): [3],
        ("CONSTRUCTS", "function:py/engine.py:make", "class:py/engine.py:engine"): [20],
        ("CONSTRUCTS", "method:py/car.py:car.__init__", "class:py/engine.py:engine"): [9, 10],
        ("CONSTRUCTS", "function:py/car.py:run_all", "class:py/engine.py:engine"): [31],
        ("CONSTRUCTS", "function:py/car.py:restart", "class:py/engine.py:engine"): [42],
        ("CALLS", "method:py/car.py:car.drive", "method:py/engine.py:engine.start"): [17, 18, 19],
        ("CALLS", "method:py/car.py:car.drive", "method:py/engine.py:engine.stop"): [20],
        ("CALLS", "method:py/car.py:car.drive", "method:py/engine.py:base.ping"): [21],
        ("CALLS", "function:py/car.py:ignite", "method:py/engine.py:engine.start"): [25],
        ("CALLS", "function:py/car.py:run_all", "method:py/engine.py:engine.stop"): [30, 34],
        ("CALLS", "function:py/car.py:run_all", "method:py/engine.py:engine.start"): [32, 37],
        ("CONSTRUCTS", "method:ts/app.ts:app.create", "class:ts/app.ts:app"): [6],
        ("CONSTRUCTS", "function:ts/app.ts:use", "class:ts/app.ts:app"): [24, 26, 31],
        ("CONSTRUCTS", "function:ts/app.ts:use", "class:ts/app.ts:box"): [27],
        ("CONSTRUCTS", "function:ts/app.ts:use", "interface:ts/base.ts:thing"): [37],
        ("CALLS", "method:ts/app.ts:app.run", "method:ts/base.ts:engine.start"): [9],
        ("CALLS", "function:ts/app.ts:use", "method:ts/base.ts:base.request"): [25, 26],
        ("CALLS", "function:ts/app.ts:use", "method:ts/app.ts:box.get"): [27],
        ("CALLS", "function:ts/app.ts:use", "method:ts/app.ts:app.run"): [28, 32],
        ("CALLS", "function:ts/app.ts:use", "method:ts/base.ts:engine.start"): [30, 35, 38],
        ("CALLS", "function:ts/app.ts:use", "method:ts/base.ts:ctor.init"): [36],
    }


def test_type_checks_narrow_receivers_and_conditional_imports_resolve_only_when_they_agree():
    g = fresh_graph("code-narrow")
    run(g.code.index(str(NARROW)))
    found = {
        (r.type, r.from_entity, r.to_entity): r.properties["lines"]
        for r in relations(g)
        if r.type in ("CALLS", "CONSTRUCTS") and r.from_entity.split(":")[1] in ("py/use.py", "ts/use.ts")
    }
    assert found == {
        ("CALLS", "function:py/use.py:guarded", "method:py/shapes.py:square.side"): [23, 27],
        ("CALLS", "function:py/use.py:asserted", "method:py/shapes.py:shape.area"): [31],
        ("CALLS", "function:py/use.py:asserted", "method:py/shapes.py:square.area"): [36],
        ("CONSTRUCTS", "function:py/use.py:asserted", "class:py/shapes.py:shape"): [34],
        ("CALLS", "function:py/use.py:imported", "function:py/_pure.py:fast"): [52],
        ("CONSTRUCTS", "function:py/use.py:imported", "class:py/shapes.py:plain"): [55],
        ("CALLS", "function:py/use.py:imported", "function:py/shapes.py:helper"): [55],
        ("CALLS", "function:py/use.py:imported", "method:py/shapes.py:square.side"): [56],
        ("CONSTRUCTS", "function:py/use.py:looped", "class:py/shapes.py:shape"): [63],
        ("CALLS", "function:ts/use.ts:guarded", "method:ts/shapes.ts:square.side"): [4, 10],
        ("CALLS", "function:ts/use.ts:guarded", "method:ts/shapes.ts:shape.area"): [6],
        ("CALLS", "function:ts/use.ts:nested", "method:ts/shapes.ts:square.side"): [17],
        ("CALLS", "function:ts/use.ts:route", "function:ts/shapes.ts:match"): [23],
        ("CONSTRUCTS", "function:ts/use.ts:looped", "class:ts/shapes.ts:shape"): [30],
    }


def test_callbacks_destructured_names_and_factory_bases_take_their_declared_types():
    g = fresh_graph("code-callbacks")
    run(g.code.index(str(CALLBACKS)))
    found = {
        (r.type, r.from_entity, r.to_entity): r.properties["lines"]
        for r in relations(g)
        if r.type in ("CALLS", "CONSTRUCTS", "EXTENDS") and r.from_entity.split(":")[1] in ("py/app.py", "ts/app.ts")
    }
    assert found == {
        ("EXTENDS", "class:py/app.py:mixed", "class:py/core.py:base"): [4],
        ("CALLS", "class:py/app.py:mixed", "function:py/core.py:make_base"): [4],
        ("CALLS", "method:py/app.py:mixed.run", "method:py/core.py:base.ping"): [6],
        ("CALLS", "function:py/app.py:use", "method:py/core.py:app.get"): [10],
        ("CALLS", "function:py/app.py:use", "method:py/core.py:context.render"): [10, 13, 16],
        ("CALLS", "function:py/app.py:use", "function:py/core.py:pair"): [12, 15],
        ("CALLS", "function:py/app.py:use", "method:py/core.py:base.ping"): [14],
        ("CALLS", "function:py/app.py:extra", "function:py/core.py:either"): [20],
        ("CALLS", "function:py/app.py:extra", "function:py/core.py:register"): [22],
        ("EXTENDS", "class:ts/app.ts:stamp", "class:ts/core.ts:base"): [7],
        ("EXTENDS", "class:ts/app.ts:kept", "class:ts/core.ts:base"): [9],
        ("CALLS", "class:ts/app.ts:stamp", "function:ts/core.ts:stamped"): [7],
        ("CALLS", "class:ts/app.ts:kept", "function:ts/core.ts:plain"): [9],
        ("CALLS", "function:ts/app.ts:use", "function:ts/core.ts:on"): [12],
        ("CALLS", "function:ts/app.ts:use", "method:ts/core.ts:context.render"): [12, 13, 14, 17, 20],
        ("CALLS", "function:ts/app.ts:use", "function:ts/core.ts:generic"): [15],
        ("CONSTRUCTS", "function:ts/app.ts:use", "class:ts/core.ts:base"): [15],
        ("CALLS", "function:ts/app.ts:use", "function:ts/core.ts:parse"): [16],
        ("CALLS", "function:ts/app.ts:use", "method:ts/core.ts:base.ping"): [18, 21, 23, 24],
        ("CALLS", "function:ts/app.ts:use", "function:ts/core.ts:list"): [19],
        ("CALLS", "function:ts/app.ts:use", "method:ts/core.ts:stamped.stamp"): [22],
        ("CONSTRUCTS", "function:ts/app.ts:use", "class:ts/app.ts:stamp"): [22, 24],
        ("CONSTRUCTS", "function:ts/app.ts:use", "class:ts/app.ts:kept"): [23],
        ("CALLS", "function:ts/app.ts:extra", "function:ts/core.ts:res"): [28],
        ("CALLS", "function:ts/app.ts:extra", "function:ts/core.ts:pairs"): [30],
    }


def test_receivers_resolve_through_the_types_variables_fields_and_returns_hold():
    g = fresh_graph("code-flow")
    run(g.code.index(str(RESOLVE)))
    by_key = {(r.from_entity, r.to_entity): r.properties for r in relations(g) if r.type == "CALLS"}
    assert [e for e in FLOWS if by_key.get(e, {}).get("resolution") != "member"] == []
    loop = by_key["function:py/flow/typed.py:process", "method:py/flow/typed.py:item.run"]
    assert loop == {"lines": [11, 14, 15], "resolution": "member"}


def test_a_stdlib_import_skips_a_same_named_sibling_and_a_bare_decorator_is_called(tmp_path):
    files = {
        "pk/__init__.py": "",
        "pk/json.py": "def dumps(x):\n    return x\n",
        "pk/imp.py": "def reload(x):\n    return x\n",
        "pk/helpers.py": "def dumps(x):\n    return x\n",
        "pk/a.py": "import json\nimport imp\nimport helpers\n\n\ndef only_stdlib():\n    return json.dumps({}), helpers.dumps(1)\n",
        "decorators.py": "def logged(f):\n    return f\n\n\ndef deco_arg(n):\n    return n\n",
        "tasks.py": "from decorators import logged, deco_arg\n\n\n@logged\ndef task():\n    return 1\n\n\n"
        "@deco_arg(3)\ndef task2():\n    return 2\n",
    }
    for name, text in files.items():
        (tmp_path / name).parent.mkdir(exist_ok=True)
        (tmp_path / name).write_text(text, "utf-8")
    g = fresh_graph("code-stdlib-decorators")
    run(g.code.index(str(tmp_path)))
    assert resolved(g) == {
        "IMPORTS file:pk/a.py file:pk/helpers.py path",
        "CALLS function:pk/a.py:only_stdlib function:pk/helpers.py:dumps import",
        "IMPORTS file:tasks.py file:decorators.py path",
        "CALLS file:tasks.py function:decorators.py:logged import",
        "CALLS file:tasks.py function:decorators.py:deco_arg import",
    }


SRC_LAYOUT = {
    "src/pkg/__init__.py": "from .core import helper\n",
    "src/pkg/core.py": "def helper(x):\n    return x\n",
    "src/pkg/api.py": "from pkg.core import helper\n\n\ndef run(x):\n    return helper(x)\n",
    "tests/test_core.py": "from pkg.core import helper\n\n\ndef test_helper():\n    helper(1)\n",
    "tests/test_pkg.py": "import pkg\n\n\ndef test_reexport():\n    pkg.helper(1)\n",
    "tests/test_mod.py": "import pkg.core\n\n\ndef test_module_attr():\n    pkg.core.helper(1)\n",
    "tests/test_api.py": "from pkg.api import run\n\n\ndef test_run():\n    run(1)\n",
    "tools/extra/__init__.py": "def f():\n    return 1\n",
    "tests/test_extra.py": "import extra\n\n\ndef test_f():\n    extra.f()\n",
    "src/pkg/plugins/__init__.py": "",
    "tests/test_plugins.py": "import plugins.web\n",
    "src/acme/api/__init__.py": "from .models import X\n",
    "src/acme/api/models.py": "X = 1\n",
    "src/beta/api/__init__.py": "from .models import Y\n",
    "src/beta/api/models.py": "Y = 1\n",
    "typings/requests/__init__.pyi": "def get(url: str) -> str: ...\n",
    "tests/test_http.py": "import requests\nfrom requests.auth import HTTPBasicAuth\n",
}
OVERLOADS = (
    "from typing import overload\n\n\nclass C:\n    @overload\n    def m(self, x: int) -> int: ...\n"
    "    @overload\n    def m(self, x: str) -> str: ...\n    def m(self, x):\n        return x\n\n\n"
    "def use():\n    return C().m(1)\n\n\n@overload\ndef f(x: int) -> int: ...\n@overload\ndef f(x: str) -> str: ...\n"
    "def f(x):\n    return x\n\n\ndef call():\n    return f(1)\n"
)


def test_a_src_layout_package_is_reached_from_tests_under_one_module_id(tmp_path):
    for name, text in SRC_LAYOUT.items():
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_text(text, "utf-8")
    g = fresh_graph("code-src-layout")
    result = run(g.code.index(str(tmp_path)))
    reached = {r.entity.id for r in run(g.code.impact("function:src/pkg/core.py:helper")).reached}
    assert reached == {
        "function:src/pkg/api.py:run",
        "function:tests/test_core.py:test_helper",
        "function:tests/test_pkg.py:test_reexport",
        "function:tests/test_mod.py:test_module_attr",
        "function:tests/test_api.py:test_run",
    }
    modules = {e.id for e in run(g.entities.list(limit=500)).items if e.type == "Module"}
    assert modules == {
        "module:python:pkg",
        "module:python:pkg.core",
        "module:python:pkg.api",
        "module:python:extra",
        "module:python:plugins.web",
        "module:python:src/acme/api/models",
        "module:python:src/beta/api/models",
        "module:python:requests",
        "module:python:requests.auth",
    }
    assert [(n.path, n.line, n.code) for n in result.notices] == [("tests/test_extra.py", 1, "unresolved_import")]


def test_an_overload_implementation_keeps_the_plain_id_and_takes_the_calls(tmp_path):
    (tmp_path / "m.py").write_text(OVERLOADS, "utf-8")
    (tmp_path / "b.py").write_text("from m import f\n\n\ndef far():\n    return f(1)\n", "utf-8")
    g = fresh_graph("code-overloads")
    run(g.code.index(str(tmp_path)))
    assert run(g.entities.get("method:m.py:c.m")).properties["signature"] == "def m(self, x):"
    reached = run(g.code.impact("method:m.py:c.m")).reached
    assert [r.entity.id for r in reached] == ["function:m.py:use"]
    reached = {r.entity.id for r in run(g.code.impact("function:m.py:f")).reached}
    assert reached == {"function:m.py:call", "function:b.py:far"}


def test_star_import_cycles_and_a_field_set_from_its_own_method_still_index(tmp_path):
    files = {
        "app.py": "from pkg import helper\n\n\ndef run():\n    return helper()\n",
        "client.py": "class Client:\n    def __init__(self):\n        self.token = self.token()\n\n"
        "    def login(self):\n        return self.token()\n",
        "pkg/__init__.py": "from .api import *\nfrom .util import *\n",
        "pkg/api.py": "from . import helper, util\n\n\ndef get():\n    return helper(), util.helper()\n",
        "pkg/util.py": "def helper():\n    return 1\n",
        "a.ts": 'export * from "./b";\nexport function one() {}\n',
        "b.ts": 'export * from "./a";\nexport function two() {}\n',
        "c.ts": 'import { missing, one } from "./b";\nexport function use() {\n  missing();\n  one();\n}\n',
    }
    for name, text in files.items():
        (tmp_path / name).parent.mkdir(exist_ok=True)
        (tmp_path / name).write_text(text, "utf-8")
    g = fresh_graph("code-cycles")
    run(g.code.index(str(tmp_path)))
    assert {edge for edge in resolved(g) if edge.startswith("CALLS")} == {
        "CALLS function:app.py:run function:pkg/util.py:helper import",
        "CALLS function:c.ts:use function:a.ts:one import",
        "CALLS function:pkg/api.py:get function:pkg/util.py:helper import",
    }


def test_a_variable_whose_bindings_disagree_stays_a_call_site(tmp_path):
    (tmp_path / "m.py").write_text(AMBIGUOUS, encoding="utf-8")
    g = fresh_graph("code-flow-ambiguous")
    run(g.code.index(str(tmp_path)))
    calls = {(r.from_entity, r.to_entity, r.properties["resolution"]) for r in relations(g) if r.type == "CALLS"}
    assert calls == {("function:m.py:alias", "function:m.py:pick", "scope")}


def test_a_static_member_access_resolves_to_the_static_definition_not_a_subclass_instance(tmp_path):
    (tmp_path / "m.ts").write_text(STATIC_MEMBER, encoding="utf-8")
    g = fresh_graph("code-static-member")
    run(g.code.index(str(tmp_path)))
    assert resolved(g) == {
        "CALLS function:m.ts:use method:m.ts:base.run scope",
        "EXTENDS class:m.ts:worker class:m.ts:base scope",
        "REFERENCES function:m.ts:use method:m.ts:base.run scope",
    }


def test_a_self_copy_preserves_a_variables_known_binding(tmp_path):
    (tmp_path / "m.ts").write_text(SELF_COPY, encoding="utf-8")
    g = fresh_graph("code-self-copy")
    run(g.code.index(str(tmp_path)))
    assert resolved(g) == {
        "CALLS function:m.ts:use function:m.ts:helper scope",
        "REFERENCES function:m.ts:use function:m.ts:helper scope",
    }


def test_a_default_import_follows_a_re_exported_default(tmp_path):
    files = {
        "Button.ts": "export default function Button() {}\nexport class Panel {}\n",
        "index.ts": 'export { default } from "./Button";\n',
        "star.ts": 'export * from "./Button";\n',
        "named.ts": 'export { Panel as default } from "./Button";\n',
        "local.ts": "function make() {}\nexport { make as default };\n",
        "use.ts": 'import Button from "./index";\nimport Panel from "./named";\nimport make from "./local";\n'
        'import Missing from "./star";\n'
        "export function use() {\n  Button();\n  make();\n  Missing();\n  return new Panel();\n}\n",
        "enc.py": "def default(value):\n    return value\n",
        "use.py": "from enc import default\n\n\ndef dump():\n    return default(1)\n",
    }
    for name, text in files.items():
        (tmp_path / name).write_text(text, "utf-8")
    g = fresh_graph("code-default-exports")
    run(g.code.index(str(tmp_path)))
    assert {edge for edge in resolved(g) if edge.startswith("C")} == {
        "CALLS function:use.ts:use function:button.ts:button import",
        "CALLS function:use.ts:use function:local.ts:make import",
        "CONSTRUCTS function:use.ts:use class:button.ts:panel import",
        "CALLS function:use.py:dump function:enc.py:default import",
    }


def test_calls_follow_a_namespace_re_export_and_impact_reaches_the_callers(tmp_path):
    files = {
        "mod.ts": "export function helper(): number {\n  return 1;\n}\n",
        "barrel.ts": "export * as ns from './mod';\n",
        "main.ts": "import * as bar from './barrel';\nexport function entry(): number {\n  return bar.ns.helper();\n}\n",
        "named.js": "import { ns } from './barrel';\nexport function pick() {\n  return ns.helper();\n}\n",
    }
    for name, text in files.items():
        (tmp_path / name).write_text(text, "utf-8")
    g = fresh_graph("code-namespace-reexport")
    run(g.code.index(str(tmp_path)))
    assert {edge for edge in resolved(g) if edge.startswith(("C", "R"))} == {
        "CALLS function:main.ts:entry function:mod.ts:helper import",
        "CALLS function:named.js:pick function:mod.ts:helper import",
        "REEXPORTS file:barrel.ts file:mod.ts path",
    }
    reached = run(g.code.impact("function:mod.ts:helper")).reached
    assert sorted(hit.entity.id for hit in reached) == ["function:main.ts:entry", "function:named.js:pick"]
    changed = run(g.code.change_impact({"mod.ts": [[1, 1]]})).reached
    assert sorted(hit.entity.id for hit in changed) == ["function:main.ts:entry", "function:named.js:pick"]


def test_commonjs_exports_and_jsx_elements_link_their_callers(tmp_path):
    files = {
        "lib.js": (
            "exports.load = function () {\n  return 1;\n};\nmodule.exports.save = () => 2;\n"
            "module.exports = { bar: () => 3, size: 4 };\nother.skip = () => 5;\n"
        ),
        "use.js": (
            "const m = require('./lib');\nconst { bar } = require('./lib');\n"
            "function main() {\n  return m.load() + m.save() + bar();\n}\n"
        ),
        "widget.tsx": "export function Widget() {\n  return <b />;\n}\n",
        "app.jsx": "import { Widget } from './widget';\nexport function App() {\n  return <div><Widget /></div>;\n}\n",
    }
    for name, text in files.items():
        (tmp_path / name).write_text(text, "utf-8")
    g = fresh_graph("code-commonjs-jsx")
    run(g.code.index(str(tmp_path)))
    assert {edge for edge in resolved(g) if edge.startswith("CALLS")} == {
        "CALLS function:use.js:main function:lib.js:load import",
        "CALLS function:use.js:main function:lib.js:save import",
        "CALLS function:use.js:main function:lib.js:bar import",
        "CALLS function:app.jsx:app function:widget.tsx:widget import",
    }
    calls = {r.to_entity for r in relations(g) if r.type == "CALL_SITE"}
    assert not {"callsite:widget.tsx:b", "callsite:app.jsx:div"} & calls
    assert not any(r.to_entity.endswith(":skip") for r in relations(g) if r.type == "CONTAINS")
    reached = run(g.code.impact("function:widget.tsx:widget")).reached
    assert [hit.entity.id for hit in reached] == ["function:app.jsx:app"]


def test_commonjs_exports_bind_no_local_name_and_jsx_members_link_in_any_case(tmp_path):
    files = {
        "inner.js": "exports.load = () => 1;\nexports.again = () => 2;\n",
        "lib.js": (
            "const { load, again } = require('./inner');\nexports.load = () => load();\n"
            "exports.again = function again() {\n  return again();\n};\n"
            "module.exports = exports = { 'quoted': function* () { yield load(); }, plain: () => 1 };\n"
            "exports.twice = () => 1;\nexports.twice = () => 2;\nfunction local() {\n  return plain();\n}\n"
            "function twice() {}\n"
        ),
        "use.js": "const m = require('./lib');\nfunction main() {\n  return m.load() + m.quoted() + m.twice();\n}\n",
        "ui.tsx": "export function button() {\n  return <b />;\n}\nexport class Form {\n  submit() {}\n}\n",
        "app.tsx": (
            "import * as UI from './ui';\nimport { button, Form } from './ui';\n"
            "export function App() {\n  const form = <Form />;\n  form.submit();\n  return <UI.button />;\n}\n"
            "export function Plain() {\n  return <button />;\n}\n"
        ),
    }
    for name, text in files.items():
        (tmp_path / name).write_text(text, "utf-8")
    g = fresh_graph("code-commonjs-scope")
    run(g.code.index(str(tmp_path)))
    assert {edge for edge in resolved(g) if edge.startswith(("CALLS", "CONSTRUCTS"))} == {
        "CALLS function:lib.js:load function:inner.js:load import",
        "CALLS function:lib.js:quoted function:inner.js:load import",
        "CALLS function:use.js:main function:lib.js:load import",
        "CALLS function:use.js:main function:lib.js:quoted import",
        "CALLS function:app.tsx:app function:ui.tsx:button import",
        "CONSTRUCTS function:app.tsx:app class:ui.tsx:form import",
    }
    assert run(g.entities.get("function:lib.js:twice")).properties["signature"] == "function twice() {}"


def test_super_calls_follow_class_bases_and_never_the_interfaces_a_class_implements(tmp_path):
    (tmp_path / "store.ts").write_text(HERITAGE, encoding="utf-8")
    g = fresh_graph("code-members-super")
    run(g.code.index(str(tmp_path)))
    rows = relations(g)
    resolved = {
        (r.type, r.from_entity, r.to_entity, r.properties["resolution"]) for r in rows if "resolution" in r.properties
    }
    assert resolved == {
        ("EXTENDS", "class:store.ts:disk", "class:store.ts:base", "scope"),
        ("IMPLEMENTS", "class:store.ts:disk", "interface:store.ts:store", "scope"),
        ("IMPLEMENTS", "class:store.ts:memory", "interface:store.ts:store", "scope"),
        ("CALLS", "method:store.ts:disk.open", "method:store.ts:base.open", "member"),
    }
    assert {(r.from_entity, r.to_entity) for r in rows if r.type == "CALL_SITE"} == {
        ("method:store.ts:disk.open", "callsite:store.ts:super.open"),
        ("method:store.ts:disk.close", "callsite:store.ts:super.close"),
        ("method:store.ts:memory.constructor", "callsite:store.ts:super"),
    }


def test_member_calls_and_bases_resolve_through_the_types_their_receivers_name():
    g = fresh_graph("code-members")
    run(g.code.index(str(RESOLVE)))
    by_key = {(r.type, r.from_entity, r.to_entity): r.properties for r in relations(g)}
    assert [e for e in MEMBERS if by_key.get(e[:3], {}).get("resolution") != e[3]] == []
    assert by_key["IMPLEMENTS", "class:ts/app.ts:service", "interface:ts/app.ts:runner"] == {
        "lines": [9],
        "resolution": "scope",
    }


def test_implicit_members_and_super_calls_resolve_through_the_enclosing_class(tmp_path):
    pytest.importorskip("tree_sitter_java")
    (tmp_path / "Box.java").write_text(JAVA, encoding="utf-8")
    (tmp_path / "sup.ts").write_text(SUPER, encoding="utf-8")
    g = fresh_graph("code-members-implicit")
    run(g.code.index(str(tmp_path)))
    resolved = {
        (r.type, r.from_entity, r.to_entity, r.properties["resolution"])
        for r in relations(g)
        if "resolution" in r.properties
    }
    assert resolved == {
        ("EXTENDS", "class:box.java:box", "class:box.java:base", "scope"),
        ("CALLS", "method:box.java:box.a", "method:box.java:box.b", "member"),
        ("CALLS", "method:box.java:box.a", "method:box.java:base.ping", "member"),
        ("EXTENDS", "class:sup.ts:b", "class:sup.ts:a", "scope"),
        ("CONSTRUCTS", "method:sup.ts:b.constructor", "class:sup.ts:a", "member"),
        ("CALLS", "method:sup.ts:b.hi", "method:sup.ts:a.hi", "member"),
        ("CALLS", "method:sup.ts:b.hi", "method:sup.ts:b.hi", "member"),
    }


def test_changing_a_callee_re_resolves_its_callers_and_deleting_it_retires_their_edges(tmp_path):
    root = tmp_path / "proj"
    shutil.copytree(RESOLVE / "py" / "basic", root)
    g = fresh_graph("code-reresolve")
    run(g.code.index(str(root)))
    call = ("CALLS", "function:main.py:main", "function:a.py:helper")
    assert call in {(r.type, r.from_entity, r.to_entity) for r in relations(g)}
    a = root / "a.py"
    a.write_text(a.read_text("utf-8").replace("def helper", "def adjust"), "utf-8")
    result = run(g.code.index(str(root)))
    assert {f.path: f.status for f in result.files if f.status != "unchanged"} == {
        "a.py": "updated",
        "main.py": "updated",
    }
    main = next(f for f in result.files if f.path == "main.py")
    assert main.source_diff is not None and len(main.source_diff.retired) == 1
    assert call not in {(r.type, r.from_entity, r.to_entity) for r in relations(g)}
    a.unlink()
    result = run(g.code.index(str(root)))
    assert {f.path: f.status for f in result.files if f.status != "unchanged"} == {
        "a.py": "removed",
        "main.py": "updated",
    }
    assert not [r for r in relations(g) if r.to_entity.startswith(("file:a.py", "class:a.py", "function:a.py"))]
    assert {f.status for f in run(g.code.index(str(root))).files} == {"unchanged"}


def test_calls_and_imports_resolve_across_files_through_imports():
    g = fresh_graph("code-scope")
    result = run(g.code.index(str(RESOLVE)))
    assert not [w for w in result.warnings if w.code == "placeholder_created"]
    assert not run(g.entities.get("function:js/math.js:add")).placeholder
    rows = relations(g)
    by_key = {(r.type, r.from_entity, r.to_entity): r.properties for r in rows}
    assert [edge for edge in RESOLVED if edge not in by_key] == []
    assert [e for e in by_key if e[0] in ("CALLS", "CONSTRUCTS") and e[1] in REFUSED] == []
    assert by_key["CALLS", "function:py/basic/main.py:main", "function:py/basic/a.py:helper"] == {
        "lines": [7],
        "resolution": "import",
    }
    assert by_key["IMPORTS", "file:js/main.js", "file:js/math.js"] == {"lines": [1, 2], "resolution": "path"}
    assert {p["resolution"] for p in by_key.values() if "resolution" in p} == {"scope", "import", "path", "member"}
    sites = {r.to_entity for r in rows if r.type == "CALL_SITE"}
    assert {"callsite:py/basic/a.py:helper", "callsite:py/basic/main.py:thing.run"} <= sites


def test_a_wrapped_callee_or_receiver_links_as_the_plain_call_does():
    g = fresh_graph("code-wrapped")
    run(g.code.index(str(WRAPPED)))
    linked = {}
    for edge in resolved(g):
        kind, caller, target, _ = edge.split(" ")
        linked.setdefault(target.rpartition(":")[2], set()).add(caller.rpartition(":")[2])
    receivers = "bang twice paren as angle satisfies loose built held chain bound typed either"
    assert linked == {
        "k.m": set(receivers.split()),
        "k.make": {"chain"},
        "dep.go": {"k.own", "deep"},
        "other.m": {"swapped"},
        "box.m": {"boxed", "boxedangle", "boxedlist", "boxedmap", "boxedornull"},
        "make": {"held", "bound"},
        "free": {"f1", "f2", "f3", "f4"},
        "k": {"make", "built", "ctor"},
        "run": {"go"},
    }
    unused = run(g.code.unused())
    assert not {"function:w.ts:free", "method:w.ts:k.m"} & {found.entity.id for found in unused.unused}


def test_a_local_name_that_hides_a_function_keeps_its_calls_as_call_sites(tmp_path):
    from selfgraph.code._model import SourceFile
    from selfgraph.code._parse import parse_file

    for name, text in SHADOWED.items():
        (tmp_path / name).write_text(text, "utf-8")
    g = fresh_graph("code-shadowed")
    run(g.code.index(str(tmp_path)))
    assert resolved(g) == {
        "CALLS function:a.py:used function:a.py:load scope",
        "CALLS function:a.py:in_lambda function:a.py:load scope",
        "CALLS function:b.ts:used function:b.ts:save scope",
        "CALLS function:b.ts:caught function:b.ts:save scope",
        "CALLS function:c.go:used function:c.go:load scope",
        "CALLS function:c.go:assigned method:c.go:worker.run member",
        "CALLS function:d.rs:used function:d.rs:load scope",
    }
    for rebound in ("if router := make():", "if [(router := r) for r in made]:"):
        text = f'router = APIRouter(prefix="/a")\n{rebound}\n    @router.get("/b")\n    def b(): ...\n'
        assert [r.path for r in parse_file(SourceFile(0, "r.py", "r.py", "python", text)).routes] == ["/b"]


def test_nested_names_win_and_variables_or_receivers_stay_call_sites(tmp_path):
    (tmp_path / "m.py").write_text(NESTED, encoding="utf-8")
    (tmp_path / "web.ts").write_text(TYPED, encoding="utf-8")
    g = fresh_graph("code-scope-nested")
    run(g.code.index(str(tmp_path)))
    rows = relations(g)
    resolved = {
        (r.type, r.from_entity, r.to_entity, r.properties["resolution"]) for r in rows if "resolution" in r.properties
    }
    assert resolved == {
        ("CALLS", "function:m.py:outer", "function:m.py:outer.helper", "scope"),
        ("CALLS", "function:web.ts:make.inner", "function:web.ts:helper", "scope"),
        ("CALLS", "function:web.ts:make", "function:web.ts:make.inner", "scope"),
        ("CONSTRUCTS", "function:web.ts:make", "class:web.ts:box", "scope"),
    }
    assert {r.to_entity for r in rows if r.type == "CALL_SITE" and r.from_entity == "function:m.py:run"} == {
        "callsite:m.py:service.save",
        "callsite:m.py:helper",
    }


def test_cpp_headers_macros_and_out_of_line_members_resolve_through_their_namespaces():
    pytest.importorskip("tree_sitter_cpp")
    pytest.importorskip("tree_sitter_c")
    g = fresh_graph("code-cpp")
    result = run(g.code.index(str(CPP)))
    assert {f.path: f.language for f in result.files}["store/api.h"] == "cpp"
    assert {line for line in resolved(g) if not line.startswith("IMPORTS")} == {
        "CALLS function:src/main.cc:run function:src/table.cc:store.tablename scope",
        "CALLS function:src/main.cc:run function:store/util.h:clamp scope",
        "CALLS function:src/main.cc:run method:src/table.cc:store.table.add member",
        "CALLS function:src/main.cc:run method:src/table.cc:store.table.count member",
        "CALLS method:src/table.cc:store.table.add method:src/table.cc:store.table.rep.weight member",
        "CALLS method:src/table.cc:store.table.count function:store/util.h:clamp scope",
    }
    assert "IMPORTS file:src/main.cc file:store/api.h path" in resolved(g)


def test_a_header_reads_as_cpp_only_beside_cpp_sources(tmp_path):
    pytest.importorskip("tree_sitter_cpp")
    pytest.importorskip("tree_sitter_c")
    for name in ("c", "cpp"):
        (tmp_path / name).mkdir()
        (tmp_path / name / "api.h").write_text("namespace api {\nclass Box {};\n}\n", "utf-8")
    (tmp_path / "c" / "main.c").write_text("int main(void) { return 0; }\n", "utf-8")
    (tmp_path / "cpp" / "main.cc").write_text("int main() { return 0; }\n", "utf-8")
    g = fresh_graph("code-cpp-headers")
    result = run(g.code.index([str(tmp_path / "c"), str(tmp_path / "cpp")]))
    assert {f.path: f.language for f in result.files if f.path.endswith(".h")} == {"c/api.h": "c", "cpp/api.h": "cpp"}


def test_a_declaration_name_with_a_control_character_is_skipped_with_a_notice():
    pytest.importorskip("tree_sitter_cpp")
    from selfgraph.code._model import SourceFile
    from selfgraph.code._parse import parse_file

    model = parse_file(SourceFile(0, "a.cpp", "a.cpp", "cpp", "void A\x01::f() {}\nvoid g() {}\n"))
    assert [d.qualified for d in model.declarations] == ["g"]
    assert ("invalid_name", 1) in {(n.code, n.line) for n in model.notices}


def test_ruby_and_php_calls_resolve_through_modules_mixins_and_namespaces():
    pytest.importorskip("tree_sitter_ruby")
    pytest.importorskip("tree_sitter_php")
    g = fresh_graph("code-ruby-php")
    run(g.code.index(str(SCRIPTS)))
    assert {line for line in resolved(g) if line.startswith("IMPORTS")} == {
        "IMPORTS file:php/src/shop/formatter/lineformatter.php file:php/src/shop/utils.php path",
        "IMPORTS file:php/tests/shop/lineformattertest.php file:php/src/shop/formatter/lineformatter.php path",
    }
    assert {line for line in resolved(g) if not line.startswith("IMPORTS")} == {
        "CALLS method:ruby/lib/shop.rb:shop.helpers.price method:ruby/lib/shop/tax.rb:shop.helpers.tax member",
        "CALLS method:ruby/lib/shop/cart.rb:shop.cart.total method:ruby/lib/shop.rb:shop.helpers.price member",
        "CALLS method:ruby/lib/shop/cart.rb:shop.cart.total method:ruby/lib/shop/cart.rb:shop.cart.empty? member",
        "CONSTRUCTS method:ruby/lib/shop/cart.rb:shop.order.run class:ruby/lib/shop/cart.rb:shop.cart scope",
        "EXTENDS class:ruby/lib/shop/cart.rb:shop.cart namespace:ruby/lib/shop.rb:shop.helpers scope",
        "CALLS method:php/src/shop/formatter/lineformatter.php:lineformatter.format "
        "method:php/src/shop/formatter/rendertrait.php:rendertrait.render member",
        "CALLS method:php/src/shop/formatter/lineformatter.php:lineformatter.format "
        "method:php/src/shop/utils.php:utils.substr import",
        "CALLS method:php/tests/shop/lineformattertest.php:lineformattertest.testformat "
        "method:php/src/shop/formatter/lineformatter.php:lineformatter.format member",
        "CALLS method:php/tests/shop/lineformattertest.php:lineformattertest.testformat "
        "method:php/src/shop/test/testcase.php:testcase.getrecord member",
        "CONSTRUCTS method:php/tests/shop/lineformattertest.php:lineformattertest.testformat "
        "class:php/src/shop/formatter/lineformatter.php:lineformatter import",
        "EXTENDS class:php/tests/shop/lineformattertest.php:lineformattertest "
        "class:php/src/shop/test/testcase.php:testcase scope",
        "IMPLEMENTS class:php/src/shop/formatter/lineformatter.php:lineformatter "
        "interface:php/src/shop/formatter/renderable.php:renderable scope",
        "IMPLEMENTS class:php/src/shop/formatter/lineformatter.php:lineformatter "
        "interface:php/src/shop/formatter/rendertrait.php:rendertrait scope",
    }


def test_go_calls_resolve_through_versioned_modules_literals_assertions_and_embedding():
    pytest.importorskip("tree_sitter_go")
    g = fresh_graph("code-go")
    run(g.code.index(str(GO)))
    assert {line for line in resolved(g) if not line.startswith("IMPORTS")} == {
        "CALLS function:mw/mw.go:wrap function:shop.go:newrouter import",
        "CALLS function:mw/mw.go:wrap method:shop.go:router.use member",
        "CALLS function:reset.go:reset method:shop.go:router.use member",
        "EXTENDS struct:shop.go:fancy struct:shop.go:writer scope",
        "CONSTRUCTS function:shop.go:newrouter struct:shop.go:router scope",
        "CALLS function:shop.go:load method:shop.go:router.use member",
        "CALLS function:shop.go:load method:shop.go:writer.flush member",
        "CALLS function:shop.go:each method:shop.go:router.use member",
        "CONSTRUCTS file:state.go struct:shop.go:router scope",
    }


GO_ALIASES = {
    "go.mod": "module ex.com/x\n\ngo 1.21\n",
    "a/a.go": (
        "package a\n\ntype Inner struct{}\nfunc (Inner) Ping() {}\n"
        "type Server struct{ in Inner }\nfunc (s *Server) Run() {}\ntype A = Server\n"
        "type P = *Server\ntype AA = A\ntype D Server\ntype AD = D\nfunc (D) Own() {}\n"
        "func (a *A) Via() {}\ntype Holder struct{ s A }\ntype Emb struct{ P }\n"
        "func made() A { return A{} }\n"
        "func use(a A, p P, aa *AA, h Holder, e Emb, ad AD, d D, s Server) {\n\ta.Run()\n"
        "\tp.Run()\n\taa.Run()\n\th.s.Run()\n\te.Run()\n\tmade().Run()\n\ta.in.Ping()\n\tvar v A\n"
        "\tv.Run()\n\tw := &A{}\n\tw.Run()\n\tad.Own()\n\ts.Via()\n\td.Run()\n\tad.Run()\n\td.in.Ping()\n}\n"
    ),
    "b/b.go": ('package b\n\nimport q "ex.com/x/a"\ntype L = q.A\nfunc use(a q.A, l L) {\n\ta.Run()\n\tl.Run()\n}\n'),
    "c/c.go": (
        'package c\n\nimport q "ex.com/x/a"\n\ntype Base struct{ deep q.Inner }\nfunc (*Base) Stop() {}\nfunc (*Base) Halt() {}\n'
        "type Wrap struct{ *Base; in q.Inner; Halt func() }\nfunc (Wrap) Mine() {}\n"
        "type W Wrap\ntype WW W\ntype Ref *Wrap\ntype Box struct{ W }\ntype Loop Again\ntype Again Loop\n"
        "func use(w W, ww WW, r Ref, b Box, p *WW, l Loop) {\n\tw.in.Ping()\n\tww.in.Ping()\n\tr.in.Ping()\n"
        "\tb.in.Ping()\n\tp.in.Ping()\n\tw.deep.Ping()\n\tw.Stop()\n\tww.Stop()\n\tb.Stop()\n\tp.Stop()\n"
        "\tw.Halt()\n\tw.Mine()\n\tl.in.Ping()\n}\n"
    ),
}


def test_calls_through_a_go_alias_reach_the_methods_of_the_type_it_stands_for(tmp_path):
    pytest.importorskip("tree_sitter_go")
    for path, text in GO_ALIASES.items():
        (tmp_path / path).parent.mkdir(exist_ok=True)
        (tmp_path / path).write_text(text, "utf-8")
    g = fresh_graph("code-go-alias")
    run(g.code.index(str(tmp_path)))
    calls = {(r.from_entity, r.to_entity): r.properties["lines"] for r in relations(g) if r.type == "CALLS"}
    assert calls == {
        ("function:a/a.go:use", "method:a/a.go:server.run"): [18, 19, 20, 21, 22, 23, 26, 28],
        ("function:a/a.go:use", "function:a/a.go:made"): [23],
        ("function:a/a.go:use", "method:a/a.go:inner.ping"): [24, 33],
        ("function:a/a.go:use", "method:a/a.go:d.own"): [29],
        ("function:a/a.go:use", "method:a/a.go:a.via"): [30],
        ("function:b/b.go:use", "method:a/a.go:server.run"): [6, 7],
        ("function:c/c.go:use", "method:a/a.go:inner.ping"): [17, 18, 19, 20, 21, 22],
        ("function:c/c.go:use", "method:c/c.go:base.stop"): [23, 24, 25, 26],
    }


def test_go_types_link_to_the_interfaces_their_methods_satisfy():
    pytest.importorskip("tree_sitter_go")
    g = fresh_graph("code-go-methods")
    run(g.code.index(str(GO_METHODS)))
    assert {line for line in resolved(g) if not line.startswith(("IMPORTS", "CONSTRUCTS"))} == {
        "CALLS function:model/model.go:lock method:model/model.go:sealed.seal member",
        "CALLS function:store/more.go:run method:model/model.go:closer.close member",
        "CALLS function:store/more.go:run method:model/model.go:keeper.keep member",
        "CALLS function:store/more.go:run method:model/model.go:lister.all member",
        "EXTENDS interface:model/model.go:keeper interface:model/model.go:closer scope",
        "EXTENDS struct:store/disk.go:cached struct:store/disk.go:disk scope",
        "EXTENDS struct:store/disk.go:held struct:store/disk.go:disk scope",
        "EXTENDS struct:store/disk.go:hidden struct:store/disk.go:disk scope",
        "EXTENDS struct:store/disk.go:local struct:store/disk.go:disk scope",
        "EXTENDS struct:store/disk.go:pair struct:store/disk.go:disk scope",
        "EXTENDS struct:store/disk.go:pair struct:store/more.go:other scope",
        "EXTENDS struct:store/disk.go:sub struct:model/model.go:base import",
        "IMPLEMENTS struct:model/model.go:base interface:model/model.go:sealed methods",
        "IMPLEMENTS struct:model/model.go:base type:model/model.go:locked methods",
        "IMPLEMENTS struct:store/disk.go:cached interface:model/model.go:closer methods",
        "IMPLEMENTS struct:store/disk.go:cached interface:model/model.go:keeper methods",
        "IMPLEMENTS struct:store/disk.go:cached interface:model/model.go:lister methods",
        "IMPLEMENTS struct:store/disk.go:disk interface:model/model.go:closer methods",
        "IMPLEMENTS struct:store/disk.go:disk interface:model/model.go:keeper methods",
        "IMPLEMENTS struct:store/disk.go:disk interface:model/model.go:lister methods",
        "IMPLEMENTS struct:store/disk.go:held interface:model/model.go:closer methods",
        "IMPLEMENTS struct:store/disk.go:held interface:model/model.go:keeper methods",
        "IMPLEMENTS struct:store/disk.go:held interface:model/model.go:lister methods",
        "IMPLEMENTS struct:store/disk.go:hidden interface:model/model.go:lister methods",
        "IMPLEMENTS struct:store/disk.go:local interface:model/model.go:closer methods",
        "IMPLEMENTS struct:store/disk.go:local interface:model/model.go:keeper methods",
        "IMPLEMENTS struct:store/disk.go:own interface:model/model.go:sizer methods",
        "IMPLEMENTS struct:store/disk.go:sub interface:model/model.go:sealed methods",
        "IMPLEMENTS struct:store/disk.go:sub type:model/model.go:locked methods",
        "IMPLEMENTS struct:store/more.go:box interface:model/model.go:closer methods",
        "IMPLEMENTS struct:store/more.go:other interface:model/model.go:closer methods",
    }
    listed = {r.to_entity for r in relations(g) if r.from_entity == "interface:model/model.go:keeper"}
    assert "method:model/model.go:keeper.keep" in listed


def test_rust_calls_resolve_through_the_crate_name_modules_and_trait_bounds():
    pytest.importorskip("tree_sitter_rust")
    g = fresh_graph("code-rust")
    run(g.code.index(str(RUST)))
    assert {line for line in resolved(g) if line.startswith("IMPORTS")} == {
        "IMPORTS file:src/lib.rs file:src/buf.rs path",
        "IMPORTS file:tests/parse.rs file:src/parse.rs path",
        "IMPORTS file:src/nested.rs file:src/parse.rs path",
        "IMPORTS file:src/nested.rs file:src/units.rs path",
        "IMPORTS file:src/nested.rs file:src/units/deep.rs path",
    }
    assert {line for line in resolved(g) if not line.startswith("IMPORTS")} == {
        "CALLS function:cli/src/main.rs:main function:cli/src/main.rs:helper import",
        "CALLS method:src/buf.rs:chain.left method:src/buf.rs:buf.remaining member",
        "CALLS function:src/buf.rs:total method:src/buf.rs:buf.remaining member",
        "CALLS function:src/buf.rs:total function:src/lib.rs:helper import",
        "CALLS function:src/lib.rs:small.add function:src/lib.rs:helper import",
        "CALLS function:src/lib.rs:small.twice function:src/lib.rs:small.add scope",
        "CALLS function:tests/parse.rs:parse method:src/parse.rs:parser.new import",
        "CALLS function:tests/parse.rs:parse method:src/parse.rs:parser.next member",
        "CALLS function:tests/parse.rs:parse method:src/parse.rs:parser.done member",
        "CALLS function:tests/parse.rs:parse function:src/lib.rs:helper import",
        "CALLS function:src/nested.rs:run function:src/units.rs:one import",
        "CALLS function:src/nested.rs:run function:src/units.rs:two import",
        "CALLS function:src/nested.rs:run function:src/units.rs:five import",
        "CALLS function:src/nested.rs:run function:src/units/deep.rs:three import",
        "CALLS function:src/nested.rs:run function:src/units/deep.rs:four import",
        "CALLS function:src/nested.rs:run method:src/parse.rs:parser.new import",
    }


def test_a_language_with_anchors_and_no_separator_joins_module_paths_with_a_slash(monkeypatch):
    pytest.importorskip("tree_sitter_rust")
    monkeypatch.delitem(TABLE["rust"]["resolve"]["modules"], "separator")
    g = fresh_graph("code-rust-slash")
    run(g.code.index(str(RUST)))
    assert "CALLS function:src/lib.rs:small.add function:src/lib.rs:helper import" in resolved(g)


def test_kotlin_calls_resolve_through_extension_functions_and_local_functions():
    for grammar in ("java", "kotlin"):
        pytest.importorskip(f"tree_sitter_{grammar}")
    g = fresh_graph("code-jvm")
    run(g.code.index(str(JVM)))
    java = "java/src/main/java/shop"
    kotlin = "kotlin/src/main/kotlin/app"
    assert {line for line in resolved(g) if line.startswith("IMPORTS")} == {
        f"IMPORTS file:{java}/store.java file:{java}/model/element.java path",
        f"IMPORTS file:{kotlin}/main.kt file:{kotlin}/util/helper.kt path",
        f"IMPORTS file:{kotlin}/main.kt file:{kotlin}/util/limits.kt path",
    }
    assert {line for line in resolved(g) if not line.startswith("IMPORTS")} == {
        f"CONSTRUCTS class:{java}/store.java:store class:{java}/model/element.java:element import",
        f"CALLS method:{java}/store.java:store.name method:{java}/model/element.java:element.settings.charset member",
        f"CALLS method:{java}/store.java:store.name method:{java}/model/element.java:element.settings member",
        f"CALLS method:{java}/store.java:store.name method:{java}/model/element.java:element.attr member",
        f"CALLS method:{java}/store.java:store.name method:{java}/model/node.java:node.attr member",
        f"EXTENDS class:{java}/model/element.java:element class:{java}/model/node.java:node scope",
        f"CONSTRUCTS method:{java}/model/element.java:element.settings class:{java}/model/element.java:element.settings "
        "member",
        f"CONSTRUCTS method:java/src/test/java/shop/storetest.java:storetest.names class:{java}/store.java:store scope",
        f"CALLS method:java/src/test/java/shop/storetest.java:storetest.names method:{java}/store.java:store.name member",
        f"CALLS method:{kotlin}/main.kt:builder.build function:{kotlin}/main.kt:builder.build.newparagraph scope",
        f"CALLS method:{kotlin}/main.kt:builder.build method:{kotlin}/main.kt:builder.newparagraph member",
        f"CALLS method:{kotlin}/main.kt:builder.build method:{kotlin}/main.kt:builder.pad member",
        f"CALLS method:{kotlin}/main.kt:builder.build method:{kotlin}/main.kt:builder.indent member",
        f"CALLS function:{kotlin}/main.kt:builder.build.depth function:{kotlin}/main.kt:builder.build.depth scope",
        f"CONSTRUCTS method:{kotlin}/main.kt:builder.build class:{kotlin}/util/helper.kt:aligninghelper import",
        f"CALLS method:{kotlin}/main.kt:builder.build method:{kotlin}/util/helper.kt:aligninghelper.align member",
        f"CALLS method:{kotlin}/main.kt:builder.build method:{kotlin}/main.kt:builder.check member",
        f"CALLS method:{kotlin}/main.kt:builder.build method:{kotlin}/util/helper.kt:string.shout import",
        f"CALLS method:{kotlin}/main.kt:builder.build method:{kotlin}/util/helper.kt:formatter.format import",
    }


def test_scala_and_csharp_calls_resolve_through_packages_namespaces_usings_and_traits():
    for grammar in ("scala", "c_sharp"):
        pytest.importorskip(f"tree_sitter_{grammar}")
    g = fresh_graph("code-scala-csharp")
    run(g.code.index(str(SCALA_CSHARP)))
    scala = "scala/src/main/scala/shop"
    render = "method:csharp/renderers/html/htmlrenderer.cs:shop.renderers.html.htmlrenderer.render"
    assert {line for line in resolved(g) if not line.startswith("IMPORTS")} == {
        "EXTENDS class:csharp/renderers/html/htmlrenderer.cs:shop.renderers.html.htmlrenderer "
        "class:csharp/renderers/textrendererbase.cs:shop.renderers.textrendererbase#2 scope",
        "EXTENDS class:csharp/renderers/textrendererbase.cs:shop.renderers.textrendererbase "
        "class:csharp/renderers/rendererbase.cs:shop.renderers.rendererbase scope",
        "EXTENDS class:csharp/renderers/textrendererbase.cs:shop.renderers.textrendererbase#2 "
        "class:csharp/renderers/textrendererbase.cs:shop.renderers.textrendererbase scope",
        f"CALLS {render} method:csharp/renderers/textrendererbase.cs:shop.renderers.textrendererbase.write member",
        f"CALLS {render} method:csharp/syntax/document.cs:shop.syntax.document.setdata member",
        f"CALLS {render} method:csharp/renderers/html/links.cs:shop.renderers.html.links.escape import",
        f"CALLS {render} method:csharp/helpers/documentextensions.cs:shop.helpers.documentextensions.countlinks import",
        "CALLS method:csharp/renderers/html/linkrenderer.cs:shop.renderers.html.linkrenderer.render "
        "method:csharp/helpers/text/escaper.cs:shop.helpers.text.escaper.escape import",
        f"IMPLEMENTS class:{scala}/page.scala:page interface:{scala}/page.scala:fancy scope",
        f"IMPLEMENTS class:{scala}/page.scala:page interface:{scala}/page.scala:plain scope",
        f"CALLS method:{scala}/page.scala:page.show method:{scala}/page.scala:fancy.render member",
        f"CONSTRUCTS method:{scala}/text.scala:text.empty class:{scala}/text.scala:text scope",
        f"IMPLEMENTS class:{scala}/xml.scala:xml interface:{scala}/factory/loader.scala:loader import",
        f"CALLS method:{scala}/xml.scala:xml.load method:{scala}/factory/loader.scala:loader.loadstring member",
        f"CONSTRUCTS method:{scala}/factory/loader.scala:loader.loadstring class:{scala}/text.scala:text scope",
        f"CALLS method:scala/src/test/scala/shop/xmltest.scala:xmltest.run method:{scala}/factory/loader.scala:"
        "loader.loadstring scope",
        f"CALLS method:scala/src/test/scala/shop/xmltest.scala:xmltest.run method:{scala}/text.scala:text.empty scope",
        f"CALLS method:scala/src/test/scala/shop/xmltest.scala:xmltest.run method:{scala}/text.scala:text.size member",
    }
