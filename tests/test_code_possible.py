from pathlib import Path

import pytest
from helpers import cli, fresh_graph, mcp_session, run

from selfgraph.code._model import ProjectModel, SourceFile
from selfgraph.code._parse import parse_file
from selfgraph.code._possible import MAX_POSSIBLE
from selfgraph.code._resolve import resolve

for grammar in ("tree_sitter_javascript", "tree_sitter_typescript", "tree_sitter_c", "tree_sitter_cpp"):
    pytest.importorskip(grammar)

FIXTURE = Path(__file__).parent / "fixtures" / "code-may-call"
LINKS = [
    ("bus.ts:fire", "handlers.ts:onHub", "event"),
    ("bus.ts:fire", "handlers.ts:onSave", "event"),
    ("bus.ts:fire", "handlers.ts:onSaveOnce", "event"),
    ("bus.ts:fireLoop", "handlers.ts:onHub", "event"),
    ("bus.ts:fireLoop", "handlers.ts:onSave", "event"),
    ("bus.ts:fireLoop", "handlers.ts:onSaveOnce", "event"),
    ("bus.ts:fireOther", "handlers.ts:onOther", "event"),
    ("bus.ts:fireSwitch", "bus.ts:inLoop", "event"),
    ("bus.ts:fireSwitch", "handlers.ts:onOther", "event"),
    ("bus.ts:fireVarLoop", "bus.ts:inVarLoop", "event"),
    ("handlers.ts:fireRemote", "handlers.ts:onRemote", "event"),
    ("ops.cc:File.read", "ops.cc:do_read", "field"),
    ("ops.cc:File.write", "ops.cc:do_write", "field"),
    ("ops.cc:run_lambda", "ops.cc:do_read", "field"),
    ("private.c:run_private", "private.c:hidden", "field"),
    ("run.c:run", "table.c:add", "field"),
    ("run.c:run", "table.c:late", "field"),
    ("run.c:run", "table.c:sub", "field"),
    ("run.c:run_cast", "table.c:add", "field"),
    ("run.c:run_cast", "table.c:late", "field"),
    ("run.c:run_cast", "table.c:sub", "field"),
    ("run.c:run_other", "run.c:other", "field"),
    ("run.c:run_shadowed", "run.c:other", "field"),
    ("run.c:run_step", "table.c:first", "field"),
    ("run.c:run_step", "table.c:second", "field"),
    ("run.c:run_undo", "run.c:swap", "field"),
    ("run.c:run_undo", "table.c:undo_add", "field"),
    ("service.js:Base.fire", "service.js:Base.onBase", "event"),
    ("service.js:Base.fire", "service.js:Job.onDone", "event"),
    ("service.js:Job.finish", "service.js:Base.onBase", "event"),
    ("service.js:Job.finish", "service.js:Job.onDone", "event"),
    ("service.js:Job.finishOwn", "service.js:Job.onOwn", "event"),
    ("service.js:ReportJob.finish", "service.js:Base.onBase", "event"),
    ("service.js:finishJob", "service.js:Base.onBase", "event"),
    ("service.js:finishJob", "service.js:Job.onDone", "event"),
    ("table.c:run_guard", "table.c:late", "field"),
    ("table.c:run_plugin", "table.c:plug", "field"),
]
BUS = 'import { EventEmitter } from "node:events";\nexport const bus = new EventEmitter();\n'
FIRE = 'import { bus } from "./bus";\nexport function fire() {\n  bus.emit("save");\n}\n'
WIRE = 'import { bus } from "./bus";\nexport function onSave() {}\nbus.on("save", onSave);\n'


def possible(root: Path) -> tuple[list[tuple[str, str, str]], list[str]]:
    """Resolve a folder without a store.

    @param root (Path): the folder.
    @return (tuple[list[tuple[str, str, str]], list[str]]): each MAY_CALL edge as caller, target, and resolution, sorted,
        and the notices about a cut.
    """
    languages = {".ts": "typescript", ".js": "javascript", ".c": "c", ".h": "c", ".cc": "cpp"}
    paths = [p for p in sorted(root.rglob("*")) if p.suffix in languages]
    files = [
        parse_file(
            SourceFile(0, p.relative_to(root).as_posix(), p.relative_to(root).as_posix(), languages[p.suffix], text)
        )
        for p in paths
        for text in [p.read_text("utf-8")]
    ]
    for f in files:
        f.id = f.source.path
        for d in f.declarations:
            d.id = f"{f.source.path.rpartition('/')[2]}:{d.qualified}"
    edges = resolve(ProjectModel([str(root)], [""], files))
    links = sorted((e.from_id, e.to_id, e.resolution) for e in edges if e.type == "MAY_CALL")
    return links, [n.message for f in files for n in f.notices if n.code == "possible_calls_cut"]


def write(root: Path, files: dict[str, str]) -> Path:
    """Write a small source tree.

    @param root (Path): the root directory.
    @param files (dict[str, str]): each file name with its text.
    @return (Path): the root.
    """
    for name, text in files.items():
        (root / name).write_text(text, encoding="utf-8")
    return root


def stored(g, **options) -> list[tuple[str, str]]:
    """List the ends of the stored MAY_CALL relations.

    @param g (SelfGraph): the graph.
    @param options (Any): more options of relations.list.
    @return (list[tuple[str, str]]): the caller and target ids, sorted.
    """
    rows = run(g.relations.list(type="MAY_CALL", limit=100, **options)).items
    return sorted((r.from_entity, r.to_entity) for r in rows)


def test_events_and_struct_fields_link_the_trigger_to_what_is_registered_on_the_same_emitter_or_type():
    links, cut = possible(FIXTURE)
    assert links == LINKS
    assert cut == []


@pytest.mark.parametrize(
    "text",
    [
        "struct s t = {0, add, 0, 0};",
        "struct s t = {VALUES, add};",
        "struct s t = {CALL(0), add};",
        "struct s t[] = {0, add};",
        "struct s { int other; int (*fn)(int); };\nstruct s t = {0, add};",
        "int (*add)(int);\nstruct s t = {0, add};",
        "void set(struct s *p, int (*add)(int)) { p->fn = add; }",
        "void set(struct s *p) { p->fn += add; }",
        "struct other { int id; int (*fn)(int); };\nstruct other t = {0, add};",
        "struct s t = " + "{" * 3000 + "add" + "}" * 3000 + ";",
    ],
)
def test_a_field_is_not_filled_when_the_initializer_does_not_settle_it(tmp_path, text):
    head = (
        "#define VALUES 1, 2\n#define CALL(x) x, x\nstatic int add(int a) { return a; }\n"
        "struct s { int id; int (*fn)(int); };\n"
    )
    trigger = "\nint run(struct s *p) { return p->fn(1); }\n"
    assert possible(write(tmp_path, {"a.c": head + text + trigger}))[0] == []
    assert possible(write(tmp_path, {"a.c": head + "struct s t = {0, add};" + trigger}))[0] == [
        ("a.c:run", "a.c:add", "field")
    ]


def test_the_links_of_one_call_are_bounded_with_a_notice(tmp_path):
    names = [f"h{i}" for i in range(MAX_POSSIBLE + 3)]
    table = ",\n".join(f"  {{{name}}}" for name in names)
    functions = "".join(f"static void {name}(void) {{}}\n" for name in names)
    run_one = "void run(int i) { table[i].fn(); }\n"
    text = f"struct entry {{ void (*fn)(void); }};\n{functions}struct entry table[] = {{\n{table}\n}};\n{run_one}"
    links, cut = possible(write(tmp_path, {"t.c": text}))
    assert {target for _, target, _ in links} == {f"t.c:{name}" for name in names[:MAX_POSSIBLE]}
    line = text.count("\n")
    assert cut == [f"line {line} may call {MAX_POSSIBLE + 3} functions; MAY_CALL links the first {MAX_POSSIBLE}"]
    result = run(fresh_graph("may-cut").code.index(str(tmp_path)))
    assert [(n.path, n.line, n.message) for n in result.notices] == [("t.c", line, cut[0])]


def test_a_link_quotes_the_trigger_and_is_retired_from_either_file(tmp_path):
    root = write(tmp_path, {"bus.ts": BUS, "fire.ts": FIRE, "wire.ts": WIRE})
    g = fresh_graph("may-history")
    link = ("function:fire.ts:fire", "function:wire.ts:onsave")
    run(g.code.index(str(root)))
    assert stored(g) == [link]
    row = run(g.relations.list(type="MAY_CALL", limit=1)).items[0]
    assert row.properties == {"lines": [3], "resolution": "event"}
    evidence = run(g.relations.evidence(row.id)).items
    assert [(e.source_id, e.quote) for e in evidence] == [("fire.ts", 'bus.emit("save")')]
    again = run(g.code.index(str(root)))
    assert {f.status for f in again.files} == {"unchanged"}

    write(root, {"wire.ts": WIRE.replace('"save"', '"load"')})
    changed = run(g.code.index(str(root)))
    assert {f.path: f.status for f in changed.files} == {
        "bus.ts": "unchanged",
        "fire.ts": "updated",
        "wire.ts": "updated",
    }
    assert stored(g) == []
    assert stored(g, as_of=row.created_at) == [link]

    write(root, {"wire.ts": WIRE})
    run(g.code.index(str(root)))
    assert stored(g) == [link]
    write(root, {"fire.ts": FIRE.replace("emit", "listeners")})
    run(g.code.index(str(root)))
    assert stored(g) == []


def test_impact_follows_possible_calls_only_when_asked(tmp_path):
    root = write(tmp_path, {"bus.ts": BUS, "fire.test.ts": FIRE, "wire.ts": WIRE})
    g = fresh_graph("may-impact")
    run(g.code.index(str(root)))
    target, caller = "function:wire.ts:onsave", "function:fire.test.ts:fire"

    def reached(result) -> set[str]:
        return {hit.entity.id for hit in result.reached}

    types = ["CALLS", "MAY_CALL"]
    assert caller not in reached(run(g.code.impact(target)))
    assert caller not in reached(run(g.code.impact(target, tests=True)))
    assert caller not in reached(run(g.code.change_impact({"wire.ts": [[2, 2]]})))
    assert reached(run(g.code.impact(target, types=types))) == {caller}
    assert reached(run(g.code.impact(target, types=types, tests=True))) == {caller}
    assert reached(run(g.code.change_impact({"wire.ts": [[2, 2]]}, types=types))) == {caller}


def test_the_cli_and_mcp_follow_possible_calls_when_asked(tmp_path, capsys, monkeypatch):
    root = write(tmp_path, {"bus.ts": BUS, "fire.ts": FIRE, "wire.ts": WIRE})
    monkeypatch.chdir(root)
    target, caller = "function:wire.ts:onsave", "function:fire.ts:fire"
    g = fresh_graph("may-cli")
    run(g.code.index(str(root)))
    asked = cli(g, ["code", "impact", target, "--relation-type", "MAY_CALL"], capsys)
    assert [hit["entity"]["id"] for hit in asked["reached"]] == [caller]
    with mcp_session("may-mcp") as srv:
        run(srv.index_code(paths=["."]))
        followed = run(srv.code_impact(target, types=["MAY_CALL"]))
        assert [hit["entity"]["id"] for hit in followed["reached"]] == [caller]
        assert caller not in [hit["entity"]["id"] for hit in run(srv.code_impact(target))["reached"]]
