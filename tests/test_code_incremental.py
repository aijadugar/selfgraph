import asyncio
import json
import os
from datetime import datetime, timezone
from pathlib import Path

import pytest
from helpers import KUZU, EmbeddedStore, extracting_llm, fresh_graph, mcp_session, run

from selfgraph import SelfGraph, StoreError, ValidationError, _ops, client
from selfgraph.cli import _code_watch, build_parser, dispatch
from selfgraph.errors import install_command

pytest.importorskip("tree_sitter_python")

FIXTURE = Path(__file__).parent / "fixtures" / "code"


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


def statuses(result) -> dict[str, str]:
    """Map each file a code index changed to its status.

    @param result (CodeIndexResult): the result.
    @return (dict[str, str]): each path that is not unchanged, with its status.
    """
    return {f.path: f.status for f in result.files if f.status != "unchanged"}


@pytest.mark.skipif(not KUZU, reason="requires an embedded auto-commit store")
@pytest.mark.parametrize("point", ["record_source", "link_version"])
def test_interrupted_code_index_retries_unlinked_version(tmp_path, monkeypatch, point):
    root = tree(tmp_path / "app", {"a.py": "def twice(x):\n    return x * 2\n"})
    path = str(tmp_path / "graph")
    record = client.record_source

    async def interrupt(*args, **kwargs):
        if point == "record_source":
            await record(*args, **kwargs)
        raise RuntimeError("interrupted index")

    async def scenario():
        with monkeypatch.context() as patch:
            patch.setattr(client, point, interrupt)
            async with SelfGraph(EmbeddedStore(path)) as graph:
                with pytest.raises(RuntimeError, match="interrupted index"):
                    await graph.code.index(root)

        async with SelfGraph(EmbeddedStore(path)) as graph:
            assert await _ops.current_versions(graph.store, graph.namespace, "a.py") == []
            tree(root, {"b.py": "def other():\n    pass\n"})
            retry = await graph.code.index(root)
            assert statuses(retry) == {"a.py": "added", "b.py": "added"}
            version = retry.files[0].source_version
            assert await _ops.current_versions(graph.store, graph.namespace, "a.py") == [version]
            source = await graph.sources.get("a.py")
            assert source and (len(source.versions), source.entities, source.relations) == (1, 2, 1)
            assert [f.status for f in (await graph.code.index(root)).files] == ["unchanged", "unchanged"]

    asyncio.run(scenario())


@pytest.mark.skipif(not KUZU, reason="requires an embedded auto-commit store")
def test_a_file_deleted_after_an_interrupted_index_is_retired(tmp_path, monkeypatch):
    root = tree(tmp_path / "app", {"b.py": "def other():\n    pass\n"})
    path = str(tmp_path / "graph")
    record = client.record_source

    async def interrupt(*args, **kwargs):
        raise RuntimeError("interrupted index")

    async def record_then_interrupt(*args, **kwargs):
        await record(*args, **kwargs)
        raise RuntimeError("interrupted index")

    async def scenario():
        async with SelfGraph(EmbeddedStore(path)) as graph:
            await graph.code.index(root)

        for name, point, stop in [
            ("b.py", "record_source", record_then_interrupt),
            ("a.py", "link_version", interrupt),
        ]:
            tree(root, {name: "def twice(x):\n    return x * 2\n"})
            with monkeypatch.context() as patch:
                patch.setattr(client, point, stop)
                patch.setattr(EmbeddedStore, "hold_writes", lambda store: None)
                async with SelfGraph(EmbeddedStore(path)) as graph:
                    with pytest.raises(RuntimeError, match="interrupted index"):
                        await graph.code.index(root)

            (Path(root) / name).unlink()
            async with SelfGraph(EmbeddedStore(path)) as graph:
                assert len((await graph.relations.list(from_entity=f"file:{name}")).items) == 1
                assert statuses(await graph.code.index(root)) == {name: "removed"}
                assert (await graph.relations.list(from_entity=f"file:{name}")).items == []
                assert statuses(await graph.code.index(root)) == {}

        async with SelfGraph(EmbeddedStore(path)) as graph:
            with monkeypatch.context() as patch:
                patch.setattr(client, "link_version", interrupt)
                stopped = await graph.insert.sync({"note.md": "Ann works at Acme."})
            assert [s.status for s in stopped.sources] == ["failed"]
            emptied = await graph.insert.sync({"note.md": ""})
            assert [(s.source_id, s.status) for s in emptied.sources] == [("note.md", "removed")]

    asyncio.run(scenario())


ONE = "import os\n\n\ndef one():\n    return os.getcwd()\n\n\ndef keep():\n    return one()\n"
TWO = "import sys\n\n\ndef two():\n    return sys.argv\n\n\ndef keep():\n    return two()\n"


@pytest.mark.skipif(not KUZU, reason="requires an embedded auto-commit store")
@pytest.mark.parametrize(
    ("earlier", "stopped", "stop", "then"),
    [
        pytest.param([ONE], TWO, "entity evidence", ONE, id="edit stopped at the entity evidence, reverted"),
        pytest.param([ONE], TWO, "entities", None, id="edit stopped at the entities, deleted"),
        pytest.param([ONE], TWO, "relations", None, id="edit stopped at the relations, deleted"),
        pytest.param([ONE], TWO, "relations", ONE, id="edit stopped at the relations, reverted"),
        pytest.param([ONE], TWO, "relations", "", id="edit stopped at the relations, emptied"),
        pytest.param([ONE], TWO, "evidence", None, id="edit stopped at the relation evidence, deleted"),
        pytest.param([ONE], TWO, "evidence", TWO + "\n", id="edit stopped at the relation evidence, edited again"),
        pytest.param([ONE, TWO], ONE, "relations", None, id="earlier text stopped at the relations, deleted"),
        pytest.param([ONE], None, "relations", ONE, id="removal stopped at the relations, restored"),
        pytest.param([ONE], None, "marks", ONE, id="removal stopped at the version marks, restored"),
        pytest.param([ONE], None, "marks", None, id="removal stopped at the version marks, still gone"),
    ],
)
def test_a_file_changed_after_a_stopped_index_holds_only_what_the_sources_state(
    tmp_path, monkeypatch, earlier, stopped, stop, then
):
    root = tree(tmp_path / "app", {"b.py": "def other():\n    pass\n"})
    file = Path(root) / "a.py"

    async def index(graph, text):
        file.unlink(missing_ok=True) if text is None else file.write_text(text, encoding="utf-8")
        return statuses(await graph.code.index(root))

    async def held(graph):
        relations = (await graph.relations.list(limit=100)).items
        ids = ["callsite:a.py:one", "callsite:a.py:two"]
        retired = await _ops.retired_entities(graph.store, graph.namespace, ids)
        return sorted((r.from_entity, r.type, r.to_entity, r.source_count) for r in relations), retired

    async def note(graph):
        ids = ["function:a.py:keep", "function:a.py:two"]
        facts = {
            "entities": [{"id": eid, "type": "Function", "name": eid.rpartition(":")[2]} for eid in ids],
            "relations": [{"from_entity": ids[0], "type": "CALLS", "to_entity": ids[1]}],
        }
        await graph.insert.facts(facts, source_id="note.md")

    def stopping(method):
        real = getattr(EmbeddedStore, method)

        async def write(self, ns, label, *args, **kwargs):
            rows = args[-1]
            marks = label == _ops.L_SOURCE_VERSION and any(row[-1].get("replaced_by") for row in rows)
            if stop == "marks" and method == "upsert_nodes" and marks:
                raise RuntimeError("interrupted index")
            await real(self, ns, label, *args, **kwargs)
            wrote = {
                "entities": method != "create_edges" and any(row[0] == "function:a.py:two" for row in rows),
                "relations": method == "create_edges" and label == _ops.L_ENTITY,
                "entity evidence": label == _ops.L_EVIDENCE,
                "evidence": label == _ops.L_EVIDENCE
                and any(row[1]["target_id"].startswith("relation:") for row in rows),
            }
            if wrote.get(stop):
                raise RuntimeError("interrupted index")

        return write

    async def scenario():
        async with SelfGraph(EmbeddedStore(str(tmp_path / "whole"))) as graph:
            for text in [*earlier, stopped]:
                await index(graph, text)
            await note(graph)
            await index(graph, then)
            whole = await held(graph)
        path = str(tmp_path / "graph")
        async with SelfGraph(EmbeddedStore(path)) as graph:
            for text in earlier:
                await index(graph, text)
            with monkeypatch.context() as patch:
                for method in ("upsert_nodes", "create_edges"):
                    patch.setattr(EmbeddedStore, method, stopping(method))
                with pytest.raises(RuntimeError, match="interrupted index"):
                    await index(graph, stopped)
        async with SelfGraph(EmbeddedStore(path)) as graph:
            await note(graph)
            assert await index(graph, then)
            assert await held(graph) == whole
            assert await index(graph, then) == {}

    asyncio.run(scenario())


@pytest.mark.skipif(not KUZU, reason="requires an embedded auto-commit store")
@pytest.mark.parametrize("stop", ["upsert_nodes", "create_edges"])
@pytest.mark.parametrize("text", [None, "Ann knows Bob."])
def test_an_insert_that_adds_to_a_linked_version_counts_its_source_on_a_retry(monkeypatch, stop, text):
    g = fresh_graph("add-stopped")
    ann, bob = ({"type": "Person", "name": name} for name in ("Ann", "Bob"))
    knows = {"from_entity": "person:ann", "type": "KNOWS", "to_entity": "person:bob"}
    whole = {"entities": [ann, bob], "relations": [knows]}

    async def insert(facts, source_id):
        if text is None:
            return await g.insert.facts(facts, source_id=source_id)
        return await g.insert.text(text, source_id=source_id, facts=facts)

    run(insert(whole, "crm"))
    run(insert({"entities": [ann]}, "wiki"))
    real = getattr(EmbeddedStore, stop)

    async def write(self, ns, label, *args, **kwargs):
        if label == _ops.L_ENTITY:
            raise RuntimeError("stopped insert")
        await real(self, ns, label, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(EmbeddedStore, stop, write)
        with pytest.raises(RuntimeError, match="stopped insert"):
            run(insert(whole, "wiki"))
    run(insert(whole, "wiki"))
    assert [r.source_count for r in run(g.relations.list()).items] == [2]
    assert run(g.entities.get("person:bob")).source_count == 2


def test_a_note_whose_extraction_failed_is_not_taken_for_an_indexed_file(tmp_path):
    name = "University of Texas MD Anderson Cancer Center"
    llm = extracting_llm(
        [("File", "setup.py"), ("Tool", "Ruff")], [("setup.py", "USES", "Ruff"), ("Ruff", "USES", name)]
    )
    g = fresh_graph("note-failed", llm=llm)
    note = {"note.md": f"setup.py uses Ruff, which {name} uses."}
    first = run(g.insert.sync(note))
    assert "extraction_partial_failure" in [w.code for w in first.warnings]
    held = [r.id for r in run(g.relations.list()).items]
    root = tree(tmp_path, {"b.py": "def other():\n    pass\n"})
    assert statuses(run(g.code.index(root))) == {"b.py": "added"}
    assert run(g.sources.get("note.md")).source_version == first.sources[0].source_version
    assert held and set(held) <= {r.id for r in run(g.relations.list()).items}
    assert [s.status for s in run(g.insert.sync(note)).sources] == ["updated"]
    llm.responses = extracting_llm([("File", "setup.py"), ("Tool", "Ruff")], [("setup.py", "USES", "Ruff")]).responses
    assert [[s.status for s in run(g.insert.sync(note)).sources] for _ in range(2)] == [["updated"], ["unchanged"]]


@pytest.mark.parametrize("text", [None, ONE, ONE + TWO], ids=["deleted", "earlier text", "new text"])
@pytest.mark.parametrize("linked", [True, False], ids=["linked", "unlinked"])
def test_an_index_refused_for_a_damaged_version_changes_nothing(tmp_path, text, linked):
    g = fresh_graph("index-damaged")
    root = tree(tmp_path, {"a.py": ONE, "b.py": "def other():\n    pass\n"})
    damaged = next(f.source_version for f in run(g.code.index(root)).files if f.path == "a.py")
    tree(root, {"a.py": TWO})
    run(g.code.index(root))

    def stored():
        labels = (_ops.L_ENTITY, _ops.L_SOURCE_VERSION, _ops.L_EVIDENCE)
        rows = [row for label in labels for row in run(g.store.match_nodes(g.namespace, label, limit=500))]
        return sorted(map(str, rows)), [r.id for r in run(g.relations.list()).items]

    row = run(g.store.get_node(g.namespace, _ops.L_SOURCE_VERSION, damaged))
    damaged = damaged if linked else "sv:unlinked"
    props = {**row, "id": damaged, "replacements_json": "["}
    run(g.store.upsert_node(g.namespace, _ops.L_SOURCE_VERSION, damaged, props))
    before = stored()
    (Path(root) / "a.py").unlink() if text is None else tree(root, {"a.py": text})
    with pytest.raises(StoreError, match="replacements_json"):
        run(g.code.index(root))
    assert stored() == before


def test_a_second_run_over_unchanged_files_writes_nothing():
    g = fresh_graph("code-again")
    run(g.code.index(str(FIXTURE)))
    rows = run(g.relations.list(limit=1000)).items
    since = max(r.created_at for r in rows)
    again = run(g.code.index(str(FIXTURE)))
    assert statuses(again) == {} and again.files
    diff = run(g.diff(since))
    assert (diff.entities_created, diff.relations_added, diff.relations_retired, diff.relations_revised) == (
        [],
        [],
        [],
        [],
    )


def test_a_go_interface_link_follows_the_methods_in_other_files(tmp_path):
    pytest.importorskip("tree_sitter_go")
    saved = "package p\n\nfunc (d *Disk) Save() error { return nil }\n"
    types = "package p\n\ntype Store interface{ Save() error }\n\ntype Disk struct{}\n"
    root = tree(tmp_path, {"a.go": types, "b.go": saved})
    g = fresh_graph("code-go-methods-edit")
    run(g.code.index(str(root)))
    link = ("struct:a.go:disk", "interface:a.go:store")
    [rel] = run(g.relations.list(type="IMPLEMENTS")).items
    [evidence] = run(g.relations.evidence(rel.id)).items
    assert (rel.from_entity, rel.to_entity, rel.properties) == (*link, {"lines": [5], "resolution": "methods"})
    assert (evidence.source_id, evidence.quote) == ("a.go", "Disk struct{}")
    assert types[evidence.start_offset : evidence.end_offset] == evidence.quote
    assert statuses(run(g.code.index(str(root)))) == {}
    before = datetime.now(timezone.utc).isoformat()
    (root / "b.go").write_text(saved.replace("Save()", "Save(all bool)"), encoding="utf-8")
    edited = run(g.code.index(str(root)))
    assert statuses(edited) == {"a.go": "updated", "b.go": "updated"} and current(g, "IMPLEMENTS") == []
    then = run(g.relations.list(type="IMPLEMENTS", as_of=before)).items
    assert [(r.from_entity, r.to_entity) for r in then] == [link]
    (root / "b.go").write_text(saved, encoding="utf-8")
    run(g.code.index(str(root)))
    assert current(g, "IMPLEMENTS") == [link]
    (root / "b.go").unlink()
    run(g.code.index(str(root)))
    assert current(g, "IMPLEMENTS") == []


def test_edit_rename_and_delete_retire_what_the_files_no_longer_contain(tmp_path):
    root = tree(tmp_path, {"a.py": "def old():\n    pass\n", "b.py": "def keep():\n    pass\n", "c.py": "X = 1\n"})
    g = fresh_graph("code-edit")
    run(g.code.index(str(root)))
    (root / "a.py").write_text("def new():\n    pass\n", encoding="utf-8")
    (root / "b.py").rename(root / "d.py")
    (root / "c.py").unlink()
    result = run(g.code.index(str(root)))
    assert statuses(result) == {"a.py": "updated", "b.py": "removed", "c.py": "removed", "d.py": "added"}
    removed = {f.path: f.source_diff.retired for f in result.files if f.status == "removed"}
    assert len(removed["b.py"]) == 1 and removed["c.py"] == []
    contains = {r.to_entity for r in run(g.relations.list(type="CONTAINS", limit=100)).items}
    assert contains == {"function:a.py:new", "function:d.py:keep"}
    old = run(g.relations.list(to_entity="function:a.py:old", include_invalidated=True)).items
    assert [r.invalidated_at is not None for r in old] == [True]
    assert [h.id for h in run(g.search("old keep", kinds=["entity"])).hits] == ["function:d.py:keep"]
    (root / "d.py").unlink()
    kept = run(g.code.index(str(root), remove_missing=False))
    assert statuses(kept) == {} and run(g.relations.list(to_entity="function:d.py:keep")).items
    with pytest.raises(ValidationError, match="remove_missing must be a boolean"):
        run(g.code.index(str(root), remove_missing="no"))


def current(g, type: str) -> list[tuple[str, str]]:
    """List the endpoints of the current relations of a type.

    @param g (SelfGraph): the graph.
    @param type (str): the relation type.
    @return (list[tuple[str, str]]): each relation's endpoints, sorted.
    """
    return sorted((r.from_entity, r.to_entity) for r in run(g.relations.list(type=type, limit=100)).items)


@pytest.mark.parametrize("remove_missing", [True, False])
def test_a_case_only_rename_retires_the_old_path(tmp_path, remove_missing):
    root = tree(tmp_path, {"Util.py": "def audit():\n    pass\n\n\ndef helper():\n    audit()\n"})
    g = fresh_graph("code-case")
    run(g.code.index(str(root)))
    assert current(g, "CALLS") == [("function:util.py:helper", "function:util.py:audit")]
    (root / "Util.py").rename(root / "util.py")
    (root / "util.py").write_text("def audit():\n    pass\n\n\ndef helper():\n    pass\n", encoding="utf-8")
    renamed = run(g.code.index(str(root), remove_missing=remove_missing))
    assert statuses(renamed) == {"Util.py": "removed", "util.py": "added"}
    assert current(g, "CALLS") == []
    assert len(current(g, "CONTAINS")) == 2
    assert statuses(run(g.code.index(str(root)))) == {}


def test_a_file_with_merge_conflict_markers_is_skipped_and_keeps_its_last_index(tmp_path):
    root = tree(tmp_path, {"a.py": "def f():\n    return 1\n"})
    g = fresh_graph("code-conflict")
    run(g.code.index(str(root)))
    conflict = "<<<<<<< HEAD\ndef f():\n    return 1\n=======\ndef f():\n    return 2\n>>>>>>> other\n"
    (root / "a.py").write_text("x = 1\n" + conflict, encoding="utf-8")
    result = run(g.code.index(str(root)))
    skip = ("a.py", "merge_conflict", "line 2 starts a merge conflict; resolve it and index again")
    assert ([(s.path, s.reason, s.message) for s in result.skipped], statuses(result), result.notices) == (
        [skip],
        {},
        [],
    )
    assert current(g, "CONTAINS") == [("file:a.py", "function:a.py:f")]


def test_a_conflicted_file_keeps_its_ids_from_a_path_that_differs_only_in_case(tmp_path):
    root = tree(tmp_path, {"Util.py": "def f():\n    return 1\n"})
    if (root / "util.py").exists():
        pytest.skip("the file system ignores case")
    (root / "util.py").write_text("def f():\n    return 2\n", encoding="utf-8")
    g = fresh_graph("code-twin")
    run(g.code.index(str(root)))
    held = [("file:util.py", "function:util.py:f"), ("file:util.py#2", "function:util.py#2:f")]
    assert current(g, "CONTAINS") == held
    (root / "Util.py").write_text("<<<<<<< HEAD\n=======\n>>>>>>> other\n", encoding="utf-8")
    (root / "util.py").write_text("\n\ndef f():\n    return 3\n", encoding="utf-8")
    assert statuses(run(g.code.index(str(root)))) == {"util.py": "updated"}
    assert current(g, "CONTAINS") == held
    places = [run(g.entities.get(eid)).properties for _, eid in held]
    assert [(p["path"], p["line"]) for p in places] == [("Util.py", 1), ("util.py", 3)]


def test_a_run_that_retires_every_file_an_earlier_root_indexed_warns(tmp_path):
    root = tree(tmp_path / "app", {"a.py": "x = 1\n", "src/b.py": "y = 2\n"})
    g = fresh_graph("code-root")
    assert "code_root_changed" not in [w.code for w in run(g.code.index(str(root))).warnings]
    narrowed = run(g.code.index(str(root / "src")))
    assert statuses(narrowed) == {"a.py": "removed", "b.py": "added", "src/b.py": "removed"}
    assert [w.message for w in narrowed.warnings if w.code == "code_root_changed"] == [
        "every file an earlier run indexed is retired, 2 in all, as when a subfolder or a file:// URL of the same "
        "code is indexed; index the earlier root to keep them"
    ]
    assert "code_root_changed" not in [w.code for w in run(g.code.index(str(root / "src"))).warnings]


def test_a_source_another_insert_stored_under_a_code_path_is_never_retired(tmp_path):
    root = tree(tmp_path, {"app.py": "def main():\n    pass\n", "b.py": "def b():\n    pass\n"})
    g = fresh_graph("code-taken")
    note = {
        "entities": [{"type": "Person", "name": "Ann"}, {"type": "Service", "name": "App"}],
        "relations": [{"from_entity": "person:ann", "type": "OWNS", "to_entity": "service:app"}],
    }
    run(g.insert.facts(note, source_id="app.py"))
    first = run(g.code.index(str(root)))
    message = "another insert stored a source under this path; retire it or store it under another id"
    assert [s.model_dump() for s in first.skipped] == [{"path": "app.py", "reason": "source_taken", "message": message}]
    assert statuses(first) == {"b.py": "added"}
    run(g.insert.facts(note, source_id="b.py"))
    (root / "b.py").unlink()
    second = run(g.code.index(str(root)))
    assert [(s.path, s.reason) for s in second.skipped] == [("app.py", "source_taken"), ("b.py", "source_taken")]
    assert (statuses(second), second.totals.retired) == ({}, 0)
    assert current(g, "OWNS") == [("person:ann", "service:app")]
    run(g.sources.retire("app.py"))
    run(g.insert.text((root / "app.py").read_text(encoding="utf-8"), source_id="app.py", facts=note))
    run(g.sources.retire("app.py"))
    assert statuses(run(g.code.index(str(root)))) == {"app.py": "added"}
    (root / "app.py").write_text("def start():\n    pass\n", encoding="utf-8")
    assert statuses(run(g.code.index(str(root)))) == {"app.py": "updated"}


def test_languages_keeps_edges_to_files_an_earlier_run_indexed(tmp_path):
    root = tree(
        tmp_path,
        {
            "a.ts": 'import { help } from "./b.js";\n\nexport function run() {\n  help();\n}\n',
            "b.js": "export function help() {}\n",
        },
    )
    g = fresh_graph("code-languages")
    run(g.code.index(str(root), languages=["typescript"]))
    assert current(g, "CALLS") == []
    run(g.code.index(str(root)))
    calls = [("function:a.ts:run", "function:b.js:help")]
    assert current(g, "CALLS") == calls
    again = run(g.code.index(str(root), languages=["typescript"], limits={"files": 1}))
    assert [(f.path, f.status) for f in again.files] == [("a.ts", "unchanged")]
    assert [(s.path, s.reason) for s in again.skipped] == [("b.js", "not_selected")]
    assert (current(g, "CALLS"), current(g, "IMPORTS")) == (calls, [("file:a.ts", "file:b.js")])
    (root / "b.js").unlink()
    assert statuses(run(g.code.index(str(root), languages=["typescript"]))) == {"a.ts": "updated", "b.js": "removed"}
    assert current(g, "CALLS") == []


def test_a_file_whose_path_a_note_took_gets_no_edges_or_placeholders(tmp_path):
    root = tree(
        tmp_path,
        {"app.py": "def main():\n    pass\n", "b.py": "from app import main\n\n\ndef run():\n    main()\n"},
    )
    g = fresh_graph("code-taken-edges")
    run(g.insert.text("Ann owns the app.", source_id="app.py", facts={}, metadata={"language": "python"}))
    result = run(g.code.index(str(root)))
    assert [(s.path, s.reason) for s in result.skipped] == [("app.py", "source_taken")]
    assert statuses(result) == {"b.py": "added"}
    assert (current(g, "CALLS"), current(g, "IMPORTS")) == ([], [])
    assert run(g.entities.list(placeholder=True)).items == []


def test_a_narrowed_run_links_only_to_declarations_the_index_holds(tmp_path):
    root = tree(
        tmp_path,
        {
            "a.ts": 'import { help } from "./b.js";\n\nexport function run() {\n  help();\n}\n',
            "b.js": "export function help() {}\n",
            "c.js": "export function declaredInAnotherFile() {}\n",
        },
    )
    g = fresh_graph("code-narrow")
    run(g.code.index(str(root)))
    calls = [("function:a.ts:run", "function:b.js:help")]
    assert current(g, "CALLS") == calls
    text = 'import { fresh, help } from "./b.js";\n\nexport function run() {\n  help();\n  fresh();\n}\n'
    (root / "a.ts").write_text(text, encoding="utf-8")
    (root / "b.js").write_text("export function help() {}\nexport function fresh() {}\n", encoding="utf-8")
    assert statuses(run(g.code.index(str(root), languages=["typescript"]))) == {"a.ts": "updated"}
    assert current(g, "CALLS") == calls
    assert run(g.entities.list(placeholder=True)).items == []
    for limits, name in (({"files": 1}, "files limit of 1"), ({"total_bytes": 90}, "total_bytes limit of 90")):
        with pytest.raises(ValidationError, match=f"languages not selected exceed the {name}"):
            run(g.code.index(str(root), languages=["typescript"], limits=limits))
    run(g.code.index(str(root)))
    assert current(g, "CALLS") == [("function:a.ts:run", "function:b.js:fresh"), *calls]


@pytest.mark.parametrize(("method", "gone"), [("_apply_facts", False), ("_in_tx", True)])
def test_a_note_stored_while_the_index_runs_is_kept(tmp_path, monkeypatch, method, gone):
    root = tree(tmp_path, {"app.py": "def main():\n    pass\n"})
    g = fresh_graph("code-race")
    run(g.code.index(str(root)))
    if gone:
        (root / "app.py").unlink()
    else:
        (root / "app.py").write_text("def start():\n    pass\n", encoding="utf-8")
    note = {
        "entities": [{"type": "Person", "name": "Ann"}, {"type": "Service", "name": "App"}],
        "relations": [{"from_entity": "person:ann", "type": "OWNS", "to_entity": "service:app"}],
    }
    write = getattr(g, method)

    async def late(*args, **kwargs):
        """Store the note just before the index writes.

        @param args (tuple): the write's arguments.
        @param kwargs (dict): the write's keyword arguments.
        @return (Any): what the write returns.
        """
        monkeypatch.setattr(g, method, write)
        await g.insert.facts(note, source_id="app.py")
        return await write(*args, **kwargs)

    monkeypatch.setattr(g, method, late)
    result = run(g.code.index(str(root)))
    assert [(s.path, s.reason) for s in result.skipped] == [("app.py", "source_taken")]
    assert (statuses(result), current(g, "OWNS")) == ({}, [("person:ann", "service:app")])


def source_marks(g) -> dict[str, list[tuple]]:
    """Read who wrote each stored version of the code files.

    @param g (SelfGraph): the graph.
    @return (dict[str, list[tuple]]): per source id, the code_index mark of each version and whether it is current.
    """
    found: dict[str, list[tuple]] = {}
    rows = run(g.store.match_nodes(g.namespace, _ops.L_SOURCE_VERSION, limit=1000))
    for row in sorted(rows, key=lambda row: (row["created_at"], row["id"])):
        if not row["source_id"].startswith("commit:"):
            found.setdefault(row["source_id"], []).append((row.get("code_index"), row.get("replaced_by") is None))
    return found


def unmark(g) -> None:
    """Take the code_index mark off every stored version, as in a graph an earlier release indexed.

    @param g (SelfGraph): the graph.
    """
    for row in run(g.store.match_nodes(g.namespace, _ops.L_SOURCE_VERSION, limit=1000)):
        run(g.store.upsert_node(g.namespace, _ops.L_SOURCE_VERSION, row["id"], {**row, "code_index": None}))


OWNS_NOTE = {
    "entities": [{"type": "Person", "name": "Ann"}, {"type": "Service", "name": "App"}],
    "relations": [{"from_entity": "person:ann", "type": "OWNS", "to_entity": "service:app"}],
}


@pytest.mark.parametrize("text", ["def one():\n    pass\n", "x = 1\n"], ids=["declares", "declares nothing"])
@pytest.mark.parametrize("then", ["unchanged", "edited", "gone"])
def test_a_file_whose_file_entity_was_deleted_is_indexed_or_retired_again(tmp_path, text, then):
    root = tree(tmp_path, {"a.py": text, "b.py": "def b():\n    pass\n"})
    g = fresh_graph("code-file-deleted")
    run(g.code.index(str(root)))
    run(g.entities.delete("file:a.py"))
    if then == "edited":
        tree(root, {"a.py": "def two():\n    pass\n"})
    elif then == "gone":
        (root / "a.py").unlink()
    result = run(g.code.index(str(root)))
    assert (result.skipped, statuses(result)) == ([], {"a.py": "removed" if then == "gone" else "updated"})
    held = {"unchanged": ["function:a.py:one"] if "one" in text else [], "edited": ["function:a.py:two"], "gone": []}
    assert [end for start, end in current(g, "CONTAINS") if start == "file:a.py"] == held[then]
    assert (run(g.sources.get("a.py")).retired_at is None) == (then != "gone")
    entity = run(g.entities.get("file:a.py"))
    assert (entity is not None and "digest" in entity.properties) == (then != "gone")
    again = run(g.code.index(str(root)))
    assert (again.skipped, statuses(again)) == ([], {})


def test_files_deleted_together_are_each_indexed_or_retired_again(tmp_path):
    root = tree(tmp_path, {name: f"def {name[0]}():\n    pass\n" for name in ("a.py", "b.py", "c.py")})
    g = fresh_graph("code-files-deleted")
    run(g.code.index(str(root)))
    run(g.entities.delete_many(["file:a.py", "file:b.py"]))
    (root / "b.py").unlink()
    kept = run(g.code.index(str(root), remove_missing=False))
    assert (kept.skipped, statuses(kept)) == ([], {"a.py": "updated"})
    assert statuses(run(g.code.index(str(root)))) == {"b.py": "removed"}


@pytest.mark.parametrize("name", ["a", "z"], ids=["sorted before its importer", "sorted after its importer"])
@pytest.mark.parametrize("retired", [False, True], ids=["current", "retired"])
def test_a_returning_file_gets_the_edges_of_its_unchanged_importers_back(tmp_path, name, retired):
    caller = f"from {name} import one\n\n\ndef run():\n    one()\n"
    root = tree(tmp_path, {f"{name}.py": "def one():\n    pass\n", "m.py": caller, "other.py": "x = 1\n"})
    g = fresh_graph("code-importer")
    run(g.code.index(str(root)))
    imports = [("file:m.py", f"file:{name}.py")]
    assert current(g, "IMPORTS") == imports
    run(g.entities.delete(f"file:{name}.py"))
    assert current(g, "IMPORTS") == []
    if retired:
        run(g.sources.retire(f"{name}.py"))
    returned = {f"{name}.py": "added" if retired else "updated", "m.py": "updated"}
    assert statuses(run(g.code.index(str(root)))) == returned
    assert current(g, "IMPORTS") == imports
    assert run(g.entities.list(placeholder=True)).items == []
    assert statuses(run(g.code.index(str(root)))) == {}


@pytest.mark.parametrize("retired", [False, True], ids=["current", "retired"])
@pytest.mark.parametrize("name", ["a", "z"], ids=["sorted before its importers", "sorted after its importers"])
def test_a_run_stopped_while_a_file_returns_still_restores_every_importer(tmp_path, monkeypatch, name, retired):
    caller = f"from {name} import one\n\n\ndef run():\n    one()\n"
    root = tree(tmp_path, {f"{name}.py": "def one():\n    pass\n", "m.py": caller, "n.py": caller})
    g = fresh_graph("code-importer-stopped")
    run(g.code.index(str(root)))
    imports = current(g, "IMPORTS")
    for allowed in (1, 2):
        run(g.entities.delete(f"file:{name}.py"))
        if retired:
            run(g.sources.retire(f"{name}.py"))
        write, calls = g._apply_facts, []

        async def stop(*args, write=write, calls=calls, allowed=allowed, **kwargs):
            """Write some files, then stop the run.

            @param args (tuple): the write's arguments.
            @param write (Callable): the write.
            @param calls (list): the writes so far.
            @param allowed (int): the writes to let through.
            @param kwargs (dict): the write's keyword arguments.
            @return (InsertResult): what the write returns.
            """
            if len(calls) == allowed:
                raise RuntimeError("stopped")
            calls.append(kwargs["source_id"])
            return await write(*args, **kwargs)

        with monkeypatch.context() as patch:
            patch.setattr(g, "_apply_facts", stop)
            with pytest.raises(RuntimeError, match="stopped"):
                run(g.code.index(str(root)))
        run(g.code.index(str(root)))
        assert current(g, "IMPORTS") == imports
        assert run(g.entities.list(placeholder=True)).items == []
        assert statuses(run(g.code.index(str(root)))) == {}


@pytest.mark.parametrize("facts", [OWNS_NOTE, "later"], ids=["facts", "later"])
@pytest.mark.parametrize("same", [True, False], ids=["same text", "other text"])
@pytest.mark.parametrize("replace", [True, False], ids=["replaces", "adds"])
def test_a_note_stored_after_the_file_entity_was_deleted_is_kept(tmp_path, facts, same, replace):
    text = "def one():\n    pass\n"
    root = tree(tmp_path, {"a.py": text, "b.py": "def b():\n    pass\n"})
    g = fresh_graph("code-note-after")
    run(g.code.index(str(root)))
    run(g.entities.delete("file:a.py"))
    body = text if same else "Ann owns the app."
    run(g.insert.text(body, source_id="a.py", facts=facts, replace_source=replace))
    marks = [(False, True)] if same else [(True, not replace), (None, True)]
    assert source_marks(g)["a.py"] == marks
    owns = current(g, "OWNS")
    for step in ("unchanged", "edited", "gone"):
        if step == "edited":
            tree(root, {"a.py": "def two():\n    pass\n"})
        elif step == "gone":
            (root / "a.py").unlink()
        result = run(g.code.index(str(root)))
        assert statuses(result) == {}
        if step != "gone":
            assert [(s.path, s.reason) for s in result.skipped] == [("a.py", "source_taken")]
        assert (source_marks(g)["a.py"], current(g, "OWNS")) == (marks, owns)


@pytest.mark.parametrize("then", ["edited", "gone"])
def test_facts_added_to_an_indexed_file_are_kept_until_the_source_is_retired(tmp_path, then):
    text = "def one():\n    pass\n"
    root = tree(tmp_path, {"a.py": text, "b.py": "def b():\n    pass\n"})
    g = fresh_graph("code-note-shared")
    run(g.code.index(str(root)))
    run(g.insert.text(text, source_id="a.py", facts=OWNS_NOTE))
    if then == "edited":
        tree(root, {"a.py": "def two():\n    pass\n"})
    else:
        (root / "a.py").unlink()
    result = run(g.code.index(str(root)))
    assert (statuses(result), [(s.path, s.reason) for s in result.skipped]) == ({}, [("a.py", "source_taken")])
    assert (source_marks(g)["a.py"], current(g, "OWNS")) == ([(False, True)], [("person:ann", "service:app")])
    run(g.sources.retire("a.py"))
    tree(root, {"a.py": text})
    assert statuses(run(g.code.index(str(root)))) == {"a.py": "added"}
    assert (source_marks(g)["a.py"], current(g, "OWNS")) == ([(True, True)], [])
    tree(root, {"a.py": "def two():\n    pass\n"})
    edited = run(g.code.index(str(root)))
    assert (edited.skipped, statuses(edited)) == ([], {"a.py": "updated"})


def test_a_replacing_note_is_never_marked_as_an_indexed_file(tmp_path):
    root = tree(tmp_path, {"a.py": "def one():\n    pass\n", "b.py": "def b():\n    pass\n"})
    g = fresh_graph("code-note-mark")
    run(g.insert.text("Ann owns the app.", source_id="gone.py", facts=OWNS_NOTE, replace_source=True))
    result = run(g.code.index(str(root)))
    assert statuses(result) == {"a.py": "added", "b.py": "added"}
    assert source_marks(g) == {"a.py": [(True, True)], "b.py": [(True, True)], "gone.py": [(None, True)]}
    assert current(g, "OWNS") == [("person:ann", "service:app")]
    run(g.insert.text("def one():\n    pass\n", source_id="a.py", facts=OWNS_NOTE))
    assert source_marks(g)["a.py"] == [(False, True)]
    run(g.code.index(str(root)))
    assert source_marks(g)["a.py"] == [(False, True)]


def test_a_graph_an_earlier_release_indexed_is_marked_by_its_next_run(tmp_path):
    root = tree(tmp_path, {"a.py": "def one():\n    pass\n", "b.py": "def b():\n    pass\n", "c.py": "x = 1\n"})
    g = fresh_graph("code-backfill")
    run(g.code.index(str(root)))
    run(g.insert.text("def b():\n    pass\n", source_id="b.py", facts=OWNS_NOTE))
    unmark(g)
    run(g.entities.create("Ping", "Thing"))
    assert statuses(run(g.code.index(str(root)))) == {}
    assert source_marks(g) == {"a.py": [(True, True)], "b.py": [(None, True)], "c.py": [(True, True)]}
    run(g.entities.delete_many(["file:a.py", "file:b.py", "file:c.py"]))
    (root / "c.py").unlink()
    result = run(g.code.index(str(root)))
    assert statuses(result) == {"a.py": "updated", "c.py": "removed"}
    assert [(s.path, s.reason) for s in result.skipped] == [("b.py", "source_taken")]


def test_a_retired_file_whose_entity_was_deleted_stays_retired(tmp_path):
    root = tree(tmp_path, {"a.py": "def one():\n    pass\n", "b.py": "def b():\n    pass\n"})
    g = fresh_graph("code-retired-deleted")
    run(g.code.index(str(root)))
    (root / "a.py").unlink()
    assert statuses(run(g.code.index(str(root)))) == {"a.py": "removed"}
    assert source_marks(g)["a.py"] == [(True, False)]
    run(g.entities.delete("file:a.py"))
    assert statuses(run(g.code.index(str(root)))) == {}
    tree(root, {"a.py": "def one():\n    pass\n"})
    assert statuses(run(g.code.index(str(root)))) == {"a.py": "added"}


def test_a_case_only_rename_after_the_file_entity_was_deleted_retires_the_old_path(tmp_path):
    root = tree(tmp_path, {"Util.py": "def audit():\n    pass\n"})
    g = fresh_graph("code-case-deleted")
    run(g.code.index(str(root)))
    run(g.entities.delete("file:util.py"))
    (root / "Util.py").rename(root / "util.py")
    renamed = run(g.code.index(str(root)))
    assert (renamed.skipped, statuses(renamed)) == ([], {"Util.py": "removed", "util.py": "added"})
    assert statuses(run(g.code.index(str(root)))) == {}


def test_paths_that_differ_in_case_are_both_found_after_their_entities_were_deleted(tmp_path):
    root = tree(tmp_path, {"a.py": "def one():\n    pass\n", "b.py": "def b():\n    pass\n"})
    g = fresh_graph("code-case-pair")
    run(g.code.index(str(root)))
    row = next(
        row
        for row in run(g.store.match_nodes(g.namespace, _ops.L_SOURCE_VERSION, limit=1000))
        if row["source_id"] == "a.py"
    )
    run(
        g.store.upsert_node(
            g.namespace, _ops.L_SOURCE_VERSION, "srcver:upper", {**row, "id": "srcver:upper", "source_id": "A.py"}
        )
    )
    run(g.entities.delete("file:a.py"))
    assert set(run(g.code._indexed()).values()) == {"A.py", "a.py", "b.py"}


def test_languages_keeps_a_file_whose_file_entity_was_deleted(tmp_path):
    root = tree(tmp_path, {"a.py": "def one():\n    pass\n", "b.js": "export function b() {}\n"})
    g = fresh_graph("code-languages-deleted")
    run(g.code.index(str(root)))
    run(g.entities.delete("file:a.py"))
    narrowed = run(g.code.index(str(root), languages=["javascript"]))
    assert statuses(narrowed) == {}
    assert [(s.path, s.reason) for s in narrowed.skipped] == [("a.py", "not_selected")]
    assert run(g.sources.get("a.py")).retired_at is None
    assert statuses(run(g.code.index(str(root)))) == {"a.py": "updated"}


@pytest.mark.skipif(not KUZU, reason="requires an embedded auto-commit store")
@pytest.mark.parametrize("stopped", ["edit", "removal"])
def test_a_file_gone_after_a_stopped_run_is_retired_without_its_file_entity(tmp_path, monkeypatch, stopped):
    root = tree(tmp_path / "app", {"a.py": ONE, "b.py": "def b():\n    pass\n"})
    path = str(tmp_path / "graph")
    module, point = (client, "link_version") if stopped == "edit" else (_ops, "_resettle_retired")

    async def interrupt(*args, **kwargs):
        raise RuntimeError("interrupted index")

    async def scenario():
        async with SelfGraph(EmbeddedStore(path)) as graph:
            await graph.code.index(root)
        if stopped == "edit":
            tree(root, {"a.py": TWO})
        else:
            (root / "a.py").unlink()
        with monkeypatch.context() as patch:
            patch.setattr(module, point, interrupt)
            patch.setattr(EmbeddedStore, "hold_writes", lambda store: None)
            async with SelfGraph(EmbeddedStore(path)) as graph:
                with pytest.raises(RuntimeError, match="interrupted index"):
                    await graph.code.index(root)
        (root / "a.py").unlink(missing_ok=True)
        async with SelfGraph(EmbeddedStore(path)) as graph:
            await graph.entities.delete("file:a.py")
            result = await graph.code.index(root)
            assert (result.skipped, statuses(result)) == ([], {"a.py": "removed"})
            assert (await graph.relations.list(from_entity="file:a.py")).items == []
            assert (await graph.entities.list(placeholder=True)).items == []
            assert statuses(await graph.code.index(root)) == {}

    asyncio.run(scenario())


def test_retirements_warn_once_per_file_and_the_result_has_run_totals(tmp_path):
    root = tree(
        tmp_path,
        {"a.py": "def f():\n    pass\n\n\ndef g():\n    f()\n\n\ndef h():\n    g()\n", "b.py": "def b():\n    pass\n"},
    )
    g = fresh_graph("code-retired")
    run(g.code.index(str(root)))
    (root / "a.py").write_text("def h():\n    pass\n", encoding="utf-8")
    (root / "b.py").unlink()
    (root / "c.py").write_text("def c():\n    pass\n", encoding="utf-8")
    result = run(g.code.index(str(root)))
    assert [(w.code, w.source_id, w.message) for w in result.warnings] == [
        (
            "fact_retired_by_source",
            "a.py",
            "6 relations were retired: source a.py no longer states them; its source_diff.retired lists them",
        ),
        (
            "fact_retired_by_source",
            "b.py",
            "1 relation was retired: source b.py was removed; its source_diff.retired lists them",
        ),
    ]
    assert result.totals.model_dump() == {
        "files": {"added": 1, "updated": 1, "unchanged": 0, "removed": 1},
        "skipped": 0,
        "skipped_by_reason": {},
        "calls": {"resolved": 0, "unresolved": 0},
        "entities": 4,
        "relations": 2,
        "retired": 7,
    }


def test_code_index_runs_when_git_is_not_on_the_path(tmp_path, monkeypatch, capsys):
    root = tree(tmp_path, {"a.py": "def a():\n    pass\n"})
    monkeypatch.setenv("PATH", str(tmp_path / "no-git-here"))
    g = fresh_graph("code-no-git")
    run(dispatch(g, build_parser().parse_args(["code", "index", str(root), "--language", "python"])))
    assert [f["status"] for f in json.loads(capsys.readouterr().out)["files"]] == ["added"]


def test_cli_code_index_runs_once_watches_and_rejects_a_bad_limit(tmp_path, capsys):
    root = tree(tmp_path, {"a.py": "def a():\n    pass\n", "b.py": "def b():\n    pass\n"})
    g = fresh_graph("code-cli")
    run(dispatch(g, build_parser().parse_args(["code", "index", str(root), "--language", "python"])))
    assert [f["status"] for f in json.loads(capsys.readouterr().out)["files"]] == ["added", "added"]
    watched = fresh_graph("code-watch")
    lines = _code_watch(
        watched, build_parser().parse_args(["code", "index", "--watch", "--watch-interval", "0.01", str(root)])
    )
    assert [run(anext(lines)) for _ in range(2)] == [
        "added a.py (1 added, 0 kept, 0 retired)",
        "added b.py (1 added, 0 kept, 0 retired)",
    ]
    (root / "a.py").write_text("def a():\n    pass\n\n\ndef c():\n    pass\n", encoding="utf-8")
    assert run(asyncio.wait_for(anext(lines), 10)) == "updated a.py (1 added, 1 kept, 0 retired)"
    run(lines.aclose())
    with pytest.raises(ValidationError, match=r"^--limit-files expects an integer, got 'x'$") as bad:
        build_parser().parse_args(["code", "index", str(root), "--limit-files", "x"])
    assert bad.value.field == "limit_files"


def test_cli_code_index_prints_one_page_of_changed_files_unless_full_result(tmp_path, capsys):
    root = tree(tmp_path, {"a.py": "def a():\n    pass\n", **{f"m{i:02}.py": f"x{i} = 1\n" for i in range(60)}})
    g = fresh_graph("code-cli-bounded")
    run(dispatch(g, build_parser().parse_args(["code", "index", str(root)])))
    capsys.readouterr()
    (root / "m59.py").write_text("x59 = 2\n", encoding="utf-8")
    run(dispatch(g, build_parser().parse_args(["code", "index", str(root)])))
    out = json.loads(capsys.readouterr().out)
    assert (len(out["files"]), out["files"][0]["path"], out["files"][0]["status"]) == (50, "m59.py", "updated")
    assert (out["counts"]["files"], out["truncated"]) == (61, True)
    run(dispatch(g, build_parser().parse_args(["code", "index", str(root), "--full-result"])))
    full = json.loads(capsys.readouterr().out)
    assert (len(full["files"]), "counts" in full, "truncated" in full) == (61, False, False)


def test_cli_code_index_cuts_only_the_json_and_text_lists_every_changed_file(tmp_path, capsys):
    root = tree(tmp_path, {f"m{i:02}.py": f"x{i} = 1\n" for i in range(60)})
    paths = [f"m{i:02}.py" for i in range(60)]
    for name, flags in (("code-text", []), ("code-quiet", ["-q"])):
        args = build_parser().parse_args(["--output", "text", *flags, "code", "index", str(root)])
        run(dispatch(fresh_graph(name), args))
        lines = capsys.readouterr().out.splitlines()
        assert [line.removeprefix("added ").split(" (")[0] for line in lines[:60]] == paths
        assert lines[60:] == ([] if flags else ["60 files: 60 added; 60 entities, 0 relations"])
    run(dispatch(fresh_graph("code-json"), build_parser().parse_args(["code", "index", str(root)])))
    assert [f["path"] for f in json.loads(capsys.readouterr().out)["files"]] == paths[:50]


def test_totals_count_skips_by_reason_and_resolved_calls(tmp_path):
    a = "def used():\n    pass\n\n\ndef go(service):\n    used()\n    service.save()\n"
    root = tree(tmp_path, {"a.py": a, "Page.vue": "<template/>\n", "big.py": "x = 1\n" * 50})
    result = run(fresh_graph("code-totals").code.index(str(root), limits={"file_bytes": 100}))
    assert result.totals.skipped_by_reason == {"too_large": 1, "unsupported": 1}
    assert result.totals.calls == {"resolved": 1, "unresolved": 1}


def test_a_property_that_no_longer_applies_is_cleared_on_the_next_run(tmp_path):
    app = "def go():\n    save()\n"
    root = tree(tmp_path, {"a.py": app, "r.js": 'export function setup(app) {\n  app.get("/x", setup);\n}\n'})
    (root / "b.py").write_text("class Store:\n    def save(self):\n        pass\n", encoding="utf-8")
    g = fresh_graph("code-lapsed")
    run(g.code.index(str(root)))

    def stated(rtype):
        rels = run(g.relations.list(type=rtype, limit=10)).items
        [found] = [r.properties for r in rels if r.to_entity in ("callsite:a.py:save", "endpoint:get-/x")]
        return found

    def codes():
        return [n.code for n in run(g.code.impact("method:b.py:store.save")).notices]

    assert stated("CALL_SITE") == {"lines": [2], "unresolved": 1}
    assert (stated("EXPOSES"), codes()) == ({"lines": [2], "resolution": "scope"}, ["unresolved_calls"])
    (root / "a.py").write_text(app + "\n\ndef save():\n    pass\n", encoding="utf-8")
    (root / "r.js").write_text('export function setup(app) {\n  app.get("/x", () => 1);\n}\n', encoding="utf-8")
    run(g.code.index(str(root)))
    assert stated("CALL_SITE") == {"lines": [2]}
    assert (stated("EXPOSES"), codes()) == ({"lines": [2]}, [])
    assert run(g.code.index(str(root))).totals.files["unchanged"] == 3


def test_grammar_missing_names_each_skipped_language_when_another_was_parsed(tmp_path, monkeypatch):
    root = tree(tmp_path, {"a.py": "def a():\n    pass\n", "b.rb": "def b\nend\n", "c.rb": "def c\nend\n"})
    monkeypatch.setattr("selfgraph.code._index.available", lambda language: language == "python")
    result = run(fresh_graph("code-grammar").code.index(str(root)))
    assert statuses(result) == {"a.py": "added"}
    assert [(w.code, w.message) for w in result.warnings] == [
        (
            "grammar_missing",
            "no grammar is installed for Ruby (2 files), so these files were not parsed; install them with "
            f"{install_command('code')} in Python, or npm install web-tree-sitter tree-sitter-ruby in TypeScript",
        )
    ]


def test_cli_code_index_notes_notices_and_unparsed_sources_once_and_when_watched(tmp_path, capsys):
    root = tree(tmp_path, {"a.py": "def broken(:\n", "b.ipynb": "{}\n", "c.swift": "func c() {}\n", "d.png": ""})
    argv = ["code", "index", str(root)]
    run(dispatch(fresh_graph("code-notes"), build_parser().parse_args(["--output", "text", *argv])))
    out, err = capsys.readouterr()
    assert out.splitlines()[-1].startswith("1 file: 1 added, 3 skipped (2 unsupported, 1 no_grammar);")
    notes = [line for line in err.splitlines() if line.startswith("note: ")]
    assert [line.split(": line")[0] for line in notes[:1]] == ["note: a.py: 1 notice"]
    assert notes[1:] == ["note: 2 source files not indexed, as no parser reads them: .ipynb 1, .swift 1"]
    lines = _code_watch(fresh_graph("code-notes-watch"), build_parser().parse_args([*argv, "--watch"]))
    assert run(anext(lines)).startswith("added a.py")
    run(lines.aclose())
    assert [line for line in capsys.readouterr().err.splitlines() if line.startswith("note: ")] == notes


def test_mcp_index_code_reads_only_inside_the_working_directory(tmp_path, monkeypatch):
    root = tree(tmp_path / "project", {"src/a.py": "def a():\n    pass\n"})
    monkeypatch.chdir(root)
    with mcp_session(prefix="mcp-code") as srv:
        summary = run(srv.index_code(paths=["src"]))
        assert summary["roots"] == [os.path.realpath(root / "src")]
        assert summary["counts"] == {"added": 1, "updated": 0, "unchanged": 0, "removed": 0}
        assert summary["changed"] == [{"path": "a.py", "status": "added", "entities": 2, "relations": 1}]
        assert run(srv.index_code())["counts"]["removed"] == 1
        for outside in ("..", str(tmp_path), "src/../.."):
            with pytest.raises(ValidationError, match=f"; {outside!r} is outside it$"):
                run(srv.index_code(paths=[outside]))
        for base in (os.path.expanduser("~"), os.sep):
            monkeypatch.chdir(base)
            with pytest.raises(ValidationError, match="which is the home or filesystem root here"):
                run(srv.index_code())


def test_only_a_language_or_grammar_skip_keeps_its_index_and_a_run_without_grammars_warns(tmp_path, monkeypatch):
    root = tree(tmp_path, {"a.py": "def a():\n    b()\n\n\ndef b():\n    pass\n"})
    g = fresh_graph("code-skip")
    run(g.code.index(str(root)))
    before = len(run(g.relations.list(limit=100)).items)
    other = run(g.code.index(str(root), languages=["go"]))
    assert [(s.path, s.reason) for s in other.skipped] == [("a.py", "not_selected")]
    assert (statuses(other), other.warnings) == ({}, [])
    monkeypatch.setattr("selfgraph.code._index.available", lambda language: False)
    bare = run(g.code.index(str(root)))
    assert [(s.path, s.reason) for s in bare.skipped] == [("a.py", "grammar_missing")] and statuses(bare) == {}
    assert [(w.code, w.message) for w in bare.warnings] == [
        (
            "grammar_missing",
            "no grammar is installed for Python (1 file), so these files were not parsed; install them with "
            f"{install_command('code')} in Python, or npm install web-tree-sitter tree-sitter-python in TypeScript",
        )
    ]
    monkeypatch.undo()
    assert len(run(g.relations.list(limit=100)).items) == before > 0
    (root / "a.py").unlink()
    assert statuses(run(g.code.index(str(root)))) == {"a.py": "removed"}
    tree(root, {"b.py": "def b():\n    c()\n\n\ndef c():\n    pass\n", "d.py": "def d():\n    pass\n"})
    run(g.code.index(str(root)))
    (root / "b.py").write_text("def e():\n    pass\n" + "#" * 200, encoding="utf-8")
    (root / "d.py").write_bytes(b"\x00\x01\x02")
    changed = run(g.code.index(str(root), limits={"file_bytes": 100}))
    assert sorted((s.path, s.reason) for s in changed.skipped) == [("b.py", "too_large"), ("d.py", "binary")]
    assert statuses(changed) == {"b.py": "removed", "d.py": "removed"}
    assert run(g.relations.list(limit=100)).items == []


@pytest.mark.skipif(
    os.name == "nt" or not hasattr(os, "geteuid") or os.geteuid() == 0,
    reason="permissions do not bind root or Windows",
)
def test_unreadable_files_and_directories_keep_their_index_and_relations(tmp_path):
    root = tree(
        tmp_path,
        {
            "a.py": "def top():\n    pass\n",
            "locked.py": "def helper():\n    pass\n\n\ndef caller():\n    helper()\n",
            "shut/c.py": "def inside():\n    leaf()\n\n\ndef leaf():\n    pass\n",
            "listed/b.py": "def outer():\n    inner()\n\n\ndef inner():\n    pass\n",
            "listed/inner/x.py": "def nested():\n    leaflet()\n\n\ndef leaflet():\n    pass\n",
            "shut/sub/d.py": "def deep():\n    pass\n",
            "shut_other/gone.py": "def gone():\n    pass\n",
            "locked.py_extra.py": "def extra():\n    pass\n",
        },
    )
    g = fresh_graph("code-unreadable")
    run(g.code.index(str(root)))
    before = len(run(g.relations.list(limit=100)).items)
    assert before > 0
    (root / "locked.py").chmod(0)
    (root / "shut").chmod(0)
    (root / "listed").chmod(0o444)
    try:
        kept = run(g.code.index(str(root)))
        assert [(s.path, s.reason) for s in kept.skipped] == [
            ("listed/b.py", "unreadable"),
            ("listed/inner", "unreadable"),
            ("locked.py", "unreadable"),
        ]
        assert [(n.path, n.code) for n in kept.notices] == [("shut", "unreadable_directory")]
        assert statuses(kept) == {}
        assert kept.totals.files["removed"] == 0
        assert len(run(g.relations.list(limit=100)).items) == before
        (root / "shut_other" / "gone.py").unlink()
        (root / "locked.py_extra.py").unlink()
        pruned = run(g.code.index(str(root)))
        assert statuses(pruned) == {"shut_other/gone.py": "removed", "locked.py_extra.py": "removed"}
        assert len(run(g.relations.list(limit=100)).items) == before - 2
    finally:
        (root / "locked.py").chmod(0o644)
        (root / "shut").chmod(0o755)
        (root / "listed").chmod(0o755)
    restored = run(g.code.index(str(root)))
    assert (statuses(restored), restored.skipped, restored.notices) == ({}, [], [])
    assert len(run(g.relations.list(limit=100)).items) == before - 2
