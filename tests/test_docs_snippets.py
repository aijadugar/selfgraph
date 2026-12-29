import ast
import builtins
import importlib
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest
from helpers import heading_slug

from selfgraph import SelfGraph, SQLiteStore

ROOT = Path(__file__).resolve().parents[1]
DOCS = sorted([ROOT / "README.md", *(ROOT / "docs").rglob("*.md"), *(ROOT / "skill").rglob("*.md")])
NEEDS_SERVER = re.compile(r"Neo4jStore|CypherStore|FalkorDBStore|HydraDBStore|PgHydraDBStore|from_env|\.connect\(")
BLOCK = re.compile(r"^( *)```python\n(.*?)^\1```", re.M | re.S)
FENCE = re.compile(r"^( *)```.*?^\1```", re.M | re.S)


QUICKSTART_CONTEXT = [
    "GRAPH [unsourced] | Jane Doe -[WORKS_AT]-> Acme",
    "GRAPH | Acme [Company]",
    "GRAPH | Jane Doe [Person]",
]
EXPECTED = {
    "README.md#quickstart": [
        "SOURCE | Jane Doe works at Acme.",
        "GRAPH | Jane Doe -[RELATED_TO]-> Acme",
        "GRAPH | Acme [Thing]",
        "GRAPH | Jane Doe [Thing]",
    ],
    "docs/inserting.md#client-protocol-models": ["person:ann"],
    "docs/quickstart.md#quickstart": ["Jane Doe Person", "Acme", *QUICKSTART_CONTEXT],
    "docs/schema.md#facts-that-change": ["company:globex", "company:acme"],
    "docs/retrieval.md#raw-cypher": ["[{'n': 1}]"],
}


PREDECLARED = {"graph", *dir(builtins)}


def blocks():
    """List every Python block in the docs, in page order.

    @return (dict[str, str]): the block's dedented code by `file#heading`, numbered after the first.
    """
    found = {}
    for path in DOCS:
        text = path.read_text(encoding="utf-8")
        for match in BLOCK.finditer(text):
            indent = len(match.group(1))
            code = "".join(line[indent:] for line in match.group(2).splitlines(keepends=True))
            headings = re.findall(r"^#+ (.+)$", FENCE.sub("", text[: match.start()]), re.M)
            slug = heading_slug(headings[-1].strip()) if headings else "top"
            key = f"{path.relative_to(ROOT).as_posix()}#{slug}"
            n = 1
            while key in found:
                n += 1
                key = f"{path.relative_to(ROOT).as_posix()}#{slug}-{n}"
            found[key] = code
    return found


def programs():
    """List the Python blocks in the docs that run on their own without a server.

    @return (dict[str, str]): the block's dedented code by `file#heading`, numbered after the first.
    """
    return {
        key: code
        for key, code in blocks().items()
        if ("asyncio.run(" in code or "with SyncSelfGraph(" in code) and not NEEDS_SERVER.search(code)
    }


SCOPES = (
    ast.FunctionDef,
    ast.AsyncFunctionDef,
    ast.ClassDef,
    ast.Lambda,
    ast.ListComp,
    ast.SetComp,
    ast.DictComp,
    ast.GeneratorExp,
)


def binds(node):
    """List the names one parsed node binds.

    @param node (ast.AST): the node.
    @return (set[str]): assigned, imported, defined, and parameter names.
    """
    if isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load):
        return {node.id}
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        return {node.name}
    if isinstance(node, ast.arg):
        return {node.arg}
    if isinstance(node, ast.alias):
        return {(node.asname or node.name).split(".")[0]}
    if isinstance(node, ast.ExceptHandler) and node.name:
        return {node.name}
    return set()


def bound_names(tree):
    """List the names a parsed block binds anywhere in it.

    @param tree (ast.Module): the parsed block.
    @return (set[str]): assigned, imported, defined, and parameter names.
    """
    return set().union(*map(binds, ast.walk(tree)))


def module_names(tree):
    """List the names a parsed block binds at module scope, which later blocks on the page can use.

    @param tree (ast.Module): the parsed block.
    @return (set[str]): names bound outside any function, class, lambda, or comprehension.
    """
    names, todo = set(), [tree]
    while todo:
        node = todo.pop()
        names |= binds(node)
        if node is tree or not isinstance(node, SCOPES):
            todo += ast.iter_child_nodes(node)
    return names


def graph_value(node, graph):
    """Look up a `graph` or `graph.<attr>...` expression on a real graph.

    @param node (ast.expr): the expression.
    @param graph (SelfGraph): the graph `graph` names.
    @return (object | None): the value, or None when the expression does not start at `graph` or misses.
    """
    if isinstance(node, ast.Name):
        return graph if node.id == "graph" else None
    if isinstance(node, ast.Attribute):
        return getattr(graph_value(node.value, graph), node.attr, None)
    return None


def missing_graph_attrs(tree, graph):
    """List the `graph.<attr>` chains a block names that the graph does not have.

    @param tree (ast.Module): the parsed block.
    @param graph (SelfGraph): the graph `graph` names.
    @return (list[str]): each missing chain as written.
    """
    return [
        ast.unparse(node)
        for node in ast.walk(tree)
        if isinstance(node, ast.Attribute)
        and (owner := graph_value(node.value, graph)) is not None
        and not hasattr(owner, node.attr)
    ]


def missing_imports(tree):
    """List the names a block imports from `selfgraph` that the package does not export.

    @param tree (ast.Module): the parsed block.
    @return (list[str]): each missing name as `module.name`.
    """
    missing = []
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module and node.module.split(".")[0] == "selfgraph":
            module = importlib.import_module(node.module)
            missing += [f"{node.module}.{a.name}" for a in node.names if not hasattr(module, a.name)]
    return missing


def python_block_problems(found):
    """Name-check Python docs blocks the way a reader pastes them, page by page.

    @param found (dict[str, str]): the block's code by `file#heading`, in page order.
    @return (dict[str, list[str]]): each failing block's undefined names, missing exports, or syntax error.
    """
    graph = SelfGraph(store=SQLiteStore(":memory:"))
    known, problems = {}, {}
    for key, code in found.items():
        page = key.split("#")[0]
        try:
            tree = compile(code, key, "exec", ast.PyCF_ONLY_AST | ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
        except SyntaxError as exc:
            problems[key] = [f"SyntaxError: {exc.msg} (line {exc.lineno})"]
            continue
        bound = bound_names(tree)
        used = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)}
        names = sorted(used - bound - PREDECLARED - known.get(page, set()))
        found = names + missing_imports(tree) + missing_graph_attrs(tree, graph)
        known[page] = known.get(page, set()) | module_names(tree)
        if found:
            problems[key] = found
    return problems


BROKEN = {
    "a.md#1": "facts = {}\n",
    "a.md#2": "print(facts)\n",
    "b.md#1": "async def main():\n    facts = {}\n",
    "b.md#2": "print(facts)\n",
    "c.md#1": "rows = [facts for facts in []]\n",
    "c.md#2": "print(facts)\n",
    "d.md#1": 'await graph.retrieve("x")\nawait graph.retreive("x")\nawait graph.entities.gett("person:jane")\n',
}


def test_docs_python_blocks_compile_and_name_only_defined_names():
    assert python_block_problems(blocks()) == {}
    assert python_block_problems(BROKEN) == {
        "b.md#2": ["facts"],
        "c.md#2": ["facts"],
        "d.md#1": ["graph.retreive", "graph.entities.gett"],
    }


def run_snippet(code, cwd):
    """Run a docs snippet as a script in a fresh interpreter.

    @param code (str): the snippet.
    @param cwd (Path): the working directory for files the snippet writes.
    @return (subprocess.CompletedProcess): the finished process.
    """
    script = cwd / "snippet.py"
    script.write_text(code, encoding="utf-8")
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(filter(None, [str(ROOT / "src"), os.environ.get("PYTHONPATH")]))}
    return subprocess.run([sys.executable, str(script)], cwd=cwd, env=env, capture_output=True, text=True, timeout=120)


def program_failures(found, tmp_path):
    """Run docs programs and collect each one that fails or prints other than the docs say.

    @param found (dict[str, str]): the program's code by `file#heading`.
    @param tmp_path (Path): the folder each program gets its own working directory in.
    @return (dict[str, list[str]]): each failing program's whole stderr, or its stdout when the output differs.
    """
    failed = {}
    for key, code in found.items():
        cwd = tmp_path / re.sub(r"[^A-Za-z0-9]+", "-", key)
        cwd.mkdir()
        done = run_snippet(code, cwd)
        if done.returncode != 0:
            failed[key] = done.stderr.strip().splitlines()
        elif key in EXPECTED and done.stdout.splitlines() != EXPECTED[key]:
            failed[key] = done.stdout.splitlines()
    return failed


def test_docs_programs_run_and_print_what_the_docs_say(tmp_path):
    pytest.importorskip("kuzu")
    found = programs()
    assert sorted(set(EXPECTED) - set(found)) == []
    assert program_failures(found, tmp_path) == {}


def test_a_failing_docs_program_shows_its_whole_error_and_runs_on_this_src(tmp_path):
    failed = program_failures(
        {
            "a.md#fails": "def inner():\n    raise ValueError('bad')\n\ninner()\n",
            "a.md#path": "import os, sys\nsys.exit(os.environ['PYTHONPATH'])\n",
        },
        tmp_path,
    )
    assert failed["a.md#fails"][0] == "Traceback (most recent call last):"
    assert failed["a.md#fails"][-1] == "ValueError: bad"
    assert failed["a.md#path"][0].split(os.pathsep)[0] == str(ROOT / "src")


def test_block_keys_use_the_github_anchor_of_their_heading():
    off = []
    for key in blocks():
        page, slug = key.split("#", 1)
        text = FENCE.sub("", (ROOT / page).read_text(encoding="utf-8"))
        slugs = {heading_slug(h.strip()) for h in re.findall(r"^#+ (.+)$", text, re.M)} | {"top"}
        if slug not in slugs and re.sub(r"-\d+$", "", slug) not in slugs:
            off.append(key)
    assert off == []
    assert heading_slug("Step 2: `graph.retrieve()`") == "step-2-graphretrieve"
