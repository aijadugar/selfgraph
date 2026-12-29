import time
from datetime import datetime, timezone
from pathlib import Path

import pytest
from helpers import fresh_graph, run

from selfgraph.code._files import check_roots, walk
from selfgraph.code._projects import Projects
from selfgraph.models import CodeLimits

pytest.importorskip("tree_sitter_typescript")

FIXTURE = Path(__file__).parent / "fixtures" / "code-workspace"
APP = "function:packages/app/main.ts:start"
CALLS = {
    (APP, "function:packages/ui/index.ts:button"),
    (APP, "function:packages/ui/panel.ts:panel"),
    (APP, "function:packages/built/src/index.ts:built"),
    (APP, "function:packages/mapped/lib/main.ts:mapped"),
    (APP, "function:packages/mapped/lib/inner/deep.ts:deep"),
    ("function:web/apps/site/index.ts:site", "function:web/libs/kit/index.ts:kit"),
    ("function:go/api/main.go:main", "function:go/api/store/store.go:open"),
    ("function:go/api/main.go:main", "function:go/lib/text/text.go:clean"),
    ("function:go/api/main.go:main", "function:go/lib/plugin/plugin.go:load"),
    ("function:rust/cli/src/main.rs:main", "function:rust/core-lib/src/lib.rs:run"),
    ("function:rust/cli/src/main.rs:main", "function:rust/core-lib/src/area.rs:size"),
    ("function:rust/core-lib/tests/run.rs:check", "function:rust/core-lib/src/lib.rs:run"),
}
SHOP = {
    "package.json": '{"workspaces": ["packages/*"]}',
    "packages/ui/package.json": '{"name": "@s/ui", "main": "index.ts"}',
    "packages/ui/index.ts": "export function button() {\n  return 1;\n}\n",
    "packages/app/package.json": '{"name": "@s/app"}',
    "packages/app/main.ts": 'import { button } from "@s/ui";\n\nexport function start() {\n  return button();\n}\n',
}
START, BUTTON = APP, "function:packages/ui/index.ts:button"


def tree(root: Path, files: dict[str, str]) -> Path:
    """Write a small source tree.

    @param root (Path): the root directory.
    @param files (dict[str, str]): each relative path with its text.
    @return (Path): the root.
    """
    for path, text in files.items():
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_text(text, encoding="utf-8")
    return root


def links(g, rtype: str = "CALLS") -> set[tuple[str, str]]:
    """List the ends of a graph's current relations of a type.

    @param g (SelfGraph): the graph.
    @param rtype (str): the relation type.
    @return (set[tuple[str, str]]): each relation's (from, to) ids.
    """
    return {(r.from_entity, r.to_entity) for r in run(g.relations.list(type=rtype, limit=200)).items}


def configs(root: Path) -> dict[str, str]:
    """Read the project files a walk finds under one root.

    @param root (Path): the root directory.
    @return (dict[str, str]): each file's text by its path.
    """
    real, prefixes = check_roots([str(root)])
    found = walk(real, prefixes, languages=None, patterns=[], limits=CodeLimits(), available=lambda language: True)
    return found.configs[0]


def entry(files: dict[str, str], text: str, indexed: set[str], kind: str = "package.json") -> list[str]:
    """Resolve a module name from app/main.ts through project files.

    @param files (dict[str, str]): the project files of one root.
    @param text (str): the module name.
    @param indexed (set[str]): the indexed files.
    @param kind (str): the kind of project file.
    @return (list[str]): the paths it maps to.
    """
    found = Projects([files]).candidates(kind, 0, "app", text, "/", lambda _, path: path if path in indexed else None)
    return [path for _, path in found]


def test_imports_resolve_between_the_packages_of_one_root():
    pytest.importorskip("tree_sitter_go")
    pytest.importorskip("tree_sitter_rust")
    g = fresh_graph("code-workspace")
    result = run(g.code.index(str(FIXTURE)))
    assert links(g) == CALLS
    assert [n for n in result.notices if n.code == "nested_project_file"] == []
    imports = {pair for pair in links(g, "IMPORTS") if pair[0] == "file:packages/app/main.ts"}
    assert {to for _, to in imports} == {
        "file:packages/ui/index.ts",
        "file:packages/ui/panel.ts",
        "file:packages/built/src/index.ts",
        "file:packages/mapped/lib/main.ts",
        "file:packages/mapped/lib/inner/deep.ts",
    }
    rows = run(g.relations.list(limit=1000)).items
    again = run(g.code.index(str(FIXTURE)))
    assert {f.status for f in again.files} == {"unchanged"}
    diff = run(g.diff(max(r.created_at for r in rows)))
    assert (diff.relations_added, diff.relations_retired, diff.relations_revised) == ([], [], [])


def test_a_change_to_only_a_project_file_moves_the_links_and_keeps_their_history(tmp_path):
    root = tree(tmp_path, SHOP)
    g = fresh_graph("code-project-edit")
    run(g.code.index(str(root)))
    (held,) = run(g.relations.list(type="CALLS", limit=10)).items
    assert (held.from_entity, held.to_entity) == (START, BUTTON)
    assert [e.quote for e in run(g.relations.evidence(held.id)).items] == ["button()"]
    before = datetime.now(timezone.utc).isoformat()
    time.sleep(0.01)
    tree(root, {"packages/ui/package.json": '{"name": "@s/kit", "main": "index.ts"}'})
    result = run(g.code.index(str(root)))
    assert {f.path: f.status for f in result.files if f.status != "unchanged"} == {"packages/app/main.ts": "updated"}
    assert links(g) == links(g, "IMPORTS") == set()
    assert [hit.entity.id for hit in run(g.code.impact(BUTTON)).reached] == []
    assert [hit.entity.id for hit in run(g.code.impact(BUTTON, as_of=before)).reached] == [START]
    tree(
        root,
        {"package.json": "{}", "pnpm-workspace.yaml": "packages:\n- packages/*\n", **dict([list(SHOP.items())[1]])},
    )
    run(g.code.index(str(root)))
    assert links(g) == {(START, BUTTON)}
    assert {f.status for f in run(g.code.index(str(root))).files} == {"unchanged"}


def test_project_files_are_read_only_inside_the_root_and_past_the_ignore_rules(tmp_path):
    outside = {
        "base.json": '{"compilerOptions": {"baseUrl": "."}}',
        "lib/package.json": '{"name": "lib"}',
    }
    tree(tmp_path, outside)
    root = tree(
        tmp_path / "root",
        {
            ".gitignore": "/made/\nlocal.json\n",
            "package.json": '{"workspaces": ["../*", "packages/../../lib", "/lib", "**"]}',
            "tsconfig.json": '{"extends": ["../base.json", "./local", "./shared", "./linked.json"]}',
            "local.json": "{}",
            "shared.json": "{}",
            "made/package.json": '{"name": "made"}',
            "node_modules/dep/package.json": '{"name": "dep"}',
            "app/package.json": '{"name": "app"}',
        },
    )
    (root / "linked.json").symlink_to(tmp_path / "base.json")
    (root / "away").symlink_to(tmp_path / "lib", target_is_directory=True)
    (root / "copy").mkdir()
    (root / "copy" / "package.json").symlink_to(tmp_path / "lib" / "package.json")
    assert sorted(configs(root)) == ["app/package.json", "package.json", "shared.json", "tsconfig.json"]


@pytest.mark.parametrize(
    ("text", "found"),
    [
        ("packages:\n  - libs/*\n", True),
        ("packages:\r\n- 'libs/*' # all\r\n# end\r\nother: 1\r\n", True),
        ('# top\n"packages": # list\n\n    -   "libs/**"\n', True),
        ("packages:\n  - ./libs/ui/\n", True),
        ("packages:\n  - '!libs/ui'\n  - libs/*\n", False),
        ("packages:\n  - libs/*\n  - '!**/ui'\n", False),
        ("packages: ['libs/*']\n", False),
        ("packages:\n  - libs/*\n  - [a]\n", False),
        ("packages:\n  - libs/*\n  - &x a\n", False),
        ("packages:\n  - 'libs/*\n", False),
        ("other:\n  - libs/*\n", False),
        ("packages:\n  - libs/*\n" + "  - a\n" * 500, False),
        ("packages:\n  - libs/*\n  - " + "a" * 257 + "\n", False),
        ("packages:\n  - lib\n  - libs\n", False),
    ],
)
def test_the_plain_packages_list_of_pnpm_workspace_yaml_is_read(text, found):
    files = {"pnpm-workspace.yaml": text, "libs/ui/package.json": '{"name": "ui"}'}
    assert entry(files, "ui", {"libs/ui/index"}) == (["libs/ui/index"] if found else [])


@pytest.mark.parametrize(
    ("fields", "text", "indexed", "path"),
    [
        ('"main": "dist/server.js"', "ui", {"ui/src/index"}, None),
        ('"main": "dist/server.js"', "ui", {"ui/src/index", "ui/src/server.js"}, "ui/src/server.js"),
        ('"main": "dist/a.js"', "ui", {"ui/a.js", "ui/src/a.js"}, None),
        ('"exports": "./lib/a.ts", "main": "b.ts"', "ui", {"ui/lib/a.ts", "ui/b.ts"}, "ui/lib/a.ts"),
        ('"exports": {"import": "./a.ts", "types": "./b.ts"}', "ui", {"ui/a.ts", "ui/b.ts"}, "ui/a.ts"),
        ('"exports": {"import": "./no.js", "types": "./b.ts"}', "ui", {"ui/b.ts"}, "ui/b.ts"),
        ('"exports": {"./x": null}', "ui/x", {"ui/x"}, None),
        ('"exports": {"./x*": "./y*.ts"}', "ui/xa", {"ui/xa", "ui/ya.ts"}, None),
        ('"exports": {"./x": "../../out.ts"}', "ui/x", {"out.ts", "ui/x"}, None),
        ('"main": 3', "ui/x", {"ui/src/x"}, "ui/src/x"),
        ('"exports": {"import": "./dist/a.js", "default": "./src/b.ts"}', "ui", {"ui/src/a.js", "ui/src/b.ts"}, None),
        ('"exports": {"import": "./dist/a.js", "types": "./b.ts"}', "ui", {"ui/src/a.js", "ui/b.ts"}, "ui/src/a.js"),
        ('"exports": "./dist/a.js", "main": "b.ts"', "ui", {"ui/src/a.js", "ui/b.ts"}, "ui/src/a.js"),
        ('"exports": ["./a.ts", "./b.ts"]', "ui", {"ui/a.ts", "ui/b.ts", "ui/index"}, None),
        ('"exports": {".": null}, "main": "index"', "ui", {"ui/index"}, None),
        ('"exports": {".": {"import": null}}', "ui", {"ui/index"}, None),
        ('"exports": {}', "ui", {"ui/index"}, None),
        ('"exports": null', "ui", {"ui/index"}, "ui/index"),
        ('"main": "' + "a/" * 600 + 'b"', "ui", {"ui/index", "ui/b"}, None),
        ('"main": "index", "size": NaN', "ui", {"ui/index"}, None),
        ('"main": "dist/commands/index.js"', "ui", {"ui/src/index", "ui/src/index.js"}, None),
        ('"main": "dist/commands/index.js"', "ui", {"ui/src/index.js", "ui/src/commands"}, "ui/src/commands"),
        (
            '"exports": {"./react": "./dist/react/index.js"}',
            "ui/react",
            {"ui/src/index.js", "ui/src/index", "ui/src/react"},
            "ui/src/react",
        ),
        ('"exports": {"./react": "./dist/react/index.js"}', "ui/react", {"ui/src/index.js", "ui/src/index"}, None),
        ('"exports": {"./types": "./dist/types/index.js"}', "ui/types", {"ui/src/index.js", "ui/src/index"}, None),
        ('"module": "dist/esm/index.mjs"', "ui", {"ui/src/index"}, "ui/src/index"),
        ('"main": "dist-cjs/a.js"', "ui", {"ui/src/a"}, "ui/src/a"),
        ('"types": "x", "main": "own/index.js"', "ui", {"ui/src/index.js", "ui/index.js"}, None),
    ],
)
def test_a_package_entry_is_the_file_its_package_json_settles(fields, text, indexed, path):
    files = {"package.json": '{"workspaces": ["ui"]}', "ui/package.json": f'{{"name": "ui", {fields}}}'}
    assert entry(files, text, indexed) == ([path] if path else [])


def test_a_go_module_under_testdata_serves_only_its_own_files():
    files = {"lib/go.mod": "module ex.com/lib\n", "lib/testdata/go.mod": "module ex.com/lib\n"}
    indexed = {"lib/text", "lib/testdata/text"}
    projects = Projects([files])
    for folder, path in (("app", "lib/text"), ("lib/testdata/x", "lib/testdata/text")):
        found = projects.candidates(
            "go.mod", 0, folder, "ex.com/lib/text", "/", lambda _, p: p if p in indexed else None
        )
        assert found == [(0, path)]


def test_the_nearest_tsconfig_takes_paths_from_the_files_it_extends():
    files = {
        "tsconfig.json": '{"compilerOptions": {"baseUrl": "top"}}',
        "app/tsconfig.json": '{"extends": ["../a.json", "../b"], "compilerOptions": {"paths": {"@/*": ["src/*"]}}}',
        "a.json": '{"extends": "./app/tsconfig.json", "compilerOptions": {"paths": {"#/*": ["lost/*"]}}}',
        "b.json": '{"compilerOptions": {"baseUrl": "base"}}',
    }
    assert entry(files, "@/x", set(), "tsconfig") == ["base/src/x", "base/@/x"]
    assert entry(files, "#/x", set(), "tsconfig") == ["base/#/x"]
    assert entry({k: v for k, v in files.items() if k != "app/tsconfig.json"}, "y", set(), "tsconfig") == ["top/y"]


def test_an_empty_or_null_option_of_a_later_tsconfig_clears_an_earlier_one():
    first = '{"compilerOptions": {"baseUrl": "base", "paths": {"@/*": ["src/*"]}}}'
    for options, expected in (
        ("{}", ["base/src/x", "base/@/x"]),
        ('{"paths": {}}', ["base/@/x"]),
        ('{"paths": null}', ["base/@/x"]),
        ('{"baseUrl": null}', ["src/x"]),
        ('{"baseUrl": ""}', ["src/x", "@/x"]),
        ('{"baseUrl": null, "paths": {}}', []),
        ('{"baseUrl": 3, "paths": []}', ["base/src/x", "base/@/x"]),
    ):
        later = {"a.json": first, "b.json": f'{{"compilerOptions": {options}}}'}
        extends = {**later, "tsconfig.json": '{"extends": ["./a.json", "./b.json"]}'}
        assert entry(extends, "@/x", set(), "tsconfig") == expected
        own = {"a.json": first, "tsconfig.json": f'{{"extends": "./a.json", "compilerOptions": {options}}}'}
        assert entry(own, "@/x", set(), "tsconfig") == expected


def test_hostile_project_files_are_read_in_linear_time():
    packages = {f"p{i}/{'a/' * 40}package.json": '{"name": "p"}' for i in range(300)}
    globs = ", ".join(f'"{"**/" * 60}{"*a" * 30}{i}"' for i in range(100))
    nested = '{"exports": ' + '{"a": ' * 20_000 + "1" + "}" * 20_001
    files = {
        "package.json": f'{{"workspaces": [{globs}]}}',
        "go.mod": "\n" * 200_000 + "module x",
        "app/package.json": nested,
        **{f"c{i}/tsconfig.json": f'{{"extends": "../c{(i + 1) % 200}/tsconfig.json"}}' for i in range(200)},
        **packages,
    }
    start = time.perf_counter()
    assert entry(files, "p", set()) == [] == entry(files, "x" + "/a" * 100_000, set(), "go.mod")
    found = Projects([files]).candidates("tsconfig", 0, "c0", "x", "/", lambda _, path: None)
    assert found == [] and time.perf_counter() - start < 20
