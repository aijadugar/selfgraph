import asyncio
import errno
import json
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path

import pytest
from helpers import AUTO_COMMIT, KUZU, SQLITE, WORKS_AT_SPEC, cli, fresh_graph, instant, run, utc, works_at
from pydantic import TypeAdapter

from selfgraph import (
    KuzuStore,
    SelfGraph,
    SnapshotEdge,
    SnapshotEnd,
    SnapshotHeader,
    SnapshotImport,
    SnapshotNode,
    SnapshotRow,
    SQLiteStore,
    StoreError,
    ValidationError,
    _ops,
    migrate,
    relation_id,
)
from selfgraph._serde import (
    L_CHUNK,
    L_EMBEDDING,
    L_ENTITY,
    L_EVIDENCE,
    L_MERGE,
    L_MERGE_ENTRY,
    L_PROFILE,
    L_SCHEDULE,
    L_SCHEMA,
    L_SOURCE,
    L_SOURCE_VERSION,
    L_STEP,
    L_TOMBSTONE,
    L_TRACE,
    LABELS,
)
from selfgraph.cli import build_parser, dispatch, main
from selfgraph.runtime import to_jsonable

ANN_ACME = relation_id("person:ann", "WORKS_AT", "company:acme")
ANN_GLOBEX = relation_id("person:ann", "WORKS_AT", "company:globex")
ENTITIES = [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}]
END = {"kind": "end", "nodes": 0, "edges": 0}


def _graph():
    return fresh_graph("snapshot", schema=WORKS_AT_SPEC, contradiction="supersede")


def _filled(g=None):
    g = g or _graph()
    facts = {"entities": ENTITIES, "relations": [works_at("acme", 2020)]}
    run(g.insert.text("Ann works at Acme since 2020.", source_id="cv", facts=facts))
    more = [{"type": "Company", "name": "Globex"}, {"type": "Person", "name": "Annie"}]
    run(g.insert.facts({"entities": more, "relations": [works_at("globex", 2021)]}))
    run(g.entities.merge("person:ann", "person:annie"))
    return g, instant()


def _rows(g):
    return [row.model_dump() for row in run(g.export_snapshot(allow_inconsistent=True))]


def _view(g, held):
    def ids(**at):
        return sorted(r.id for r in run(g.retrieve("Ann", **at)).subgraph.relations)

    return {
        "hits": [(hit.kind, hit.id) for hit in run(g.search("Ann Acme")).hits],
        "as_of": ids(as_of=utc(2020, 6)),
        "known_at": ids(known_at=held),
        "versions": to_jsonable(run(g.relations.versions(ANN_ACME))),
        "merges": to_jsonable(run(g.entities.merges("person:ann")).items),
    }


def test_snapshot_restores_sources_passages_versions_merges_and_timestamps():
    g, held = _filled()
    rows = run(g.export_snapshot(allow_inconsistent=True))
    back = _graph()
    assert run(back.import_snapshot(rows)) == SnapshotImport(nodes=len(rows) - 1 - 4 - 1 - 1, edges=4)
    again = run(back.export_snapshot(allow_inconsistent=True))
    assert again[0] == SnapshotHeader(version=1, namespace=back.namespace)
    assert again[1:] == rows[1:]
    view = _view(back, held)
    assert view == _view(g, held)
    assert ("passage", f"{run(g.relations.evidence(ANN_ACME)).items[0].source_version}:chunk:0") in view["hits"]
    assert view["as_of"] == [ANN_ACME]
    assert view["known_at"] == [ANN_GLOBEX]
    assert [v.invalidated_at for v in run(back.relations.versions(ANN_ACME))] == [utc(2021)]
    assert view["merges"][0]["absorbed_id"] == "person:annie"


def test_snapshot_rows_and_import_counts_are_typed_and_dump_to_the_jsonl_rows():
    g, _ = _filled()
    rows = run(g.export_snapshot(allow_inconsistent=True))
    kinds = [SnapshotHeader, SnapshotNode, SnapshotEdge, SnapshotEnd]
    assert [type(rows[i]) for i in (0, 1, -2, -1)] == kinds
    assert TypeAdapter(list[SnapshotRow]).validate_python(_rows(g)) == rows
    end = rows[-1]
    assert isinstance(end, SnapshotEnd)
    assert run(_graph().import_snapshot(_rows(g))) == SnapshotImport(nodes=end.nodes - 1, edges=end.edges)


def test_import_snapshot_needs_an_empty_namespace_and_valid_rows():
    g, _ = _filled()
    rows = _rows(g)
    with pytest.raises(ValidationError) as err:
        run(g.import_snapshot(rows))
    assert (str(err.value), err.value.code, err.value.field) == (
        f"cannot import a snapshot into namespace {g.namespace!r}: it already holds data; import into another "
        "namespace (--namespace in the CLI), pass replace to swap its data (--replace), or drop it with "
        "drop-namespace first",
        "invalid_argument",
        "namespace",
    )
    bad = [
        ({"rows": rows}, "snapshot must be a list of rows, got object"),
        ([], "snapshot is empty; it starts with a header row with kind 'snapshot' and version 1"),
        ([END], "snapshot row 0 is not a header; a snapshot starts with a row with kind 'snapshot' and version 1"),
        ([{**rows[0], "version": 2}], "snapshot version 2 is not supported; this release reads version 1"),
        (
            [rows[0], {**rows[1], "label": "Nope"}, {**END, "nodes": 1}],
            "snapshot row 1 is not a valid node or edge row",
        ),
        (
            [rows[0], {**rows[-2], "from_id": None}, {**END, "edges": 1}],
            "snapshot row 1 is not a valid node or edge row",
        ),
        ([rows[0], {**END, "nodes": True}], "snapshot has no end row with kind 'end'"),
        (
            [rows[0], rows[1], rows[1], {**END, "nodes": 2}],
            f"snapshot row 2 repeats the {rows[1]['label']} node '{rows[1]['props']['id']}'",
        ),
    ]
    for given, message in bad:
        with pytest.raises(ValidationError, match=message) as err:
            run(_graph().import_snapshot(given))
        assert err.value.field == "snapshot"


def test_import_snapshot_rejects_an_edge_whose_endpoint_is_not_a_node_row():
    g = _graph()
    run(g.insert.facts({"entities": ENTITIES, "relations": [works_at("acme", 2020)]}))
    rows = _rows(g)
    kept = [r for r in rows[:-1] if not (r["kind"] == "node" and r["props"]["id"] == "company:acme")]
    kept.append({**rows[-1], "nodes": rows[-1]["nodes"] - 1})
    edge = next(i for i, r in enumerate(kept) if r["kind"] == "edge" and r["to_id"] == "company:acme")
    with pytest.raises(ValidationError) as err:
        run(_graph().import_snapshot(kept))
    assert (str(err.value), err.value.code, err.value.field) == (
        f"snapshot row {edge} is an edge whose to node Entity 'company:acme' is not a node row in the snapshot",
        "invalid_argument",
        "snapshot",
    )


def test_cli_exports_snapshot_jsonl_that_import_snapshot_restores(capsys, tmp_path):
    g, _ = _filled()
    rows = _rows(g)
    from selfgraph.cli import build_parser, dispatch

    run(dispatch(g, build_parser().parse_args(["export", "snapshot", "--allow-inconsistent"])))
    assert [json.loads(line) for line in capsys.readouterr().out.splitlines()] == rows
    path = str(tmp_path / "graph.jsonl")
    counts = {"nodes": len(rows) - 6, "edges": 4}
    assert cli(g, ["export", "snapshot", "--allow-inconsistent", path], capsys) == {"file": path, **counts}
    back = _graph()
    imported = cli(back, ["import", "snapshot", path], capsys)
    assert imported == {"file": path, "namespace": back.namespace, **counts, "nodes": len(rows) - 7}
    assert _rows(back)[1:] == rows[1:]


def test_import_snapshot_replace_swaps_the_data_after_checking_the_rows():
    g, _ = _filled()
    rows = _rows(g)
    run(g.entities.create("Extra", "Person"))
    with pytest.raises(ValidationError, match="snapshot row 2 repeats"):
        run(g.import_snapshot([rows[0], rows[1], rows[1], {**END, "nodes": 2}], replace=True))
    assert run(g.entities.get("person:extra")) is not None
    assert run(g.import_snapshot(rows, replace=True)).edges == rows[-1]["edges"]
    assert run(g.entities.get("person:extra")) is None
    assert [r for r in _rows(g) if r.get("label") != L_SCHEMA] == [r for r in rows if r.get("label") != L_SCHEMA]


@pytest.mark.skipif(AUTO_COMMIT, reason="an auto-commit store keeps the drop when the restore fails")
def test_import_snapshot_replace_keeps_the_old_data_when_the_restore_fails(monkeypatch):
    g, _ = _filled()
    rows = _rows(g)

    async def fail(*args):
        raise ValidationError("restore failed")

    monkeypatch.setattr("selfgraph.client.restore_rows", fail)
    with pytest.raises(ValidationError, match="restore failed"):
        run(g.import_snapshot(rows, replace=True))
    assert _rows(g) == rows


def test_cli_export_snapshot_keeps_a_file_unless_there_is_something_to_export(capsys, tmp_path):
    path = tmp_path / "graph.jsonl"
    path.write_text("last good backup\n", encoding="utf-8")
    empty = fresh_graph()
    with pytest.raises(ValidationError) as err:
        cli(empty, ["export", "snapshot", "--allow-inconsistent", str(path)], capsys)
    assert (str(err.value), err.value.field) == (
        f"cannot write the snapshot to {str(path)!r}: namespace {empty.namespace!r} holds nothing to export and the "
        "file exists; pass --namespace with the namespace to export, or --force to replace the file",
        "file",
    )
    assert path.read_text(encoding="utf-8") == "last good backup\n"
    assert cli(empty, ["export", "snapshot", "--allow-inconsistent", str(path), "--force"], capsys)["nodes"] == 0
    g, _ = _filled()
    assert cli(g, ["export", "snapshot", "--allow-inconsistent", str(path)], capsys)["nodes"] == len(_rows(g)) - 6


def test_cli_import_snapshot_replace_restores_into_a_namespace_that_holds_data(capsys, tmp_path):
    g, _ = _filled()
    path = str(tmp_path / "graph.jsonl")
    cli(g, ["export", "snapshot", "--allow-inconsistent", path], capsys)
    run(g.entities.create("Extra", "Person"))
    assert cli(g, ["import", "snapshot", path, "--replace"], capsys)["edges"] == 4
    assert run(g.entities.get("person:extra")) is None


def test_cli_import_snapshot_names_the_file_line_and_another_source_namespace(capsys, tmp_path):
    g = _graph()
    header = {"kind": "snapshot", "version": 1, "namespace": "elsewhere"}
    bad = tmp_path / "bad.jsonl"
    bad.write_text("\n" + "\n".join(json.dumps(row) for row in [header, {"kind": "x"}, END]), encoding="utf-8")
    with pytest.raises(ValidationError) as exc:
        cli(g, ["import", "snapshot", str(bad)], capsys)
    assert str(exc.value) == f"snapshot row 1 is not a valid node or edge row (line 3 of {str(bad)!r})"
    good = tmp_path / "good.jsonl"
    good.write_text(f"{json.dumps(header)}\n{json.dumps(END)}\n", encoding="utf-8")
    assert cli(g, ["import", "snapshot", str(good)], capsys) == {
        "file": str(good),
        "namespace": g.namespace,
        "nodes": 0,
        "edges": 0,
    }
    run(dispatch(g, build_parser().parse_args(["import", "snapshot", str(good)])))
    assert (
        f"the snapshot was exported from namespace 'elsewhere' and is now in {g.namespace!r}" in capsys.readouterr().err
    )


def test_cli_exports_snapshot_and_facts_to_stdout_for_a_dash(capsys, monkeypatch, tmp_path):
    g, _ = _filled()
    monkeypatch.chdir(tmp_path)
    run(dispatch(g, build_parser().parse_args(["export", "snapshot", "--allow-inconsistent", "-"])))
    assert [json.loads(line) for line in capsys.readouterr().out.splitlines()] == _rows(g)
    facts = cli(g, ["export", "facts", "-"], capsys)
    again = to_jsonable(run(g.export_facts()))
    assert facts["exported_at"] < again["exported_at"]
    assert {**facts, "exported_at": None} == {**again, "exported_at": None}
    assert list(tmp_path.iterdir()) == []


def test_import_snapshot_refuses_a_cut_off_snapshot_before_writing():
    g, _ = _filled()
    rows = _rows(g)
    back = _graph()
    held = rows[-1]["nodes"], rows[-1]["edges"]
    cut = [
        (rows[:-1], "snapshot has no end row with kind 'end' and its node and edge counts, so it may be cut off"),
        (rows[:5], "snapshot has no end row with kind 'end'"),
        (
            [*rows[:-3], rows[-1]],
            f"snapshot end row counts {held[0]} nodes and {held[1]} edges, but the snapshot holds "
            f"{held[0]} nodes and {held[1] - 2} edges, so it may be cut off; nothing was written",
        ),
    ]
    for given, message in cut:
        with pytest.raises(ValidationError, match=message) as err:
            run(back.import_snapshot(given))
        assert (err.value.code, err.value.field) == ("invalid_argument", "snapshot")
    assert _rows(back)[1:] == [END]
    assert run(back.import_snapshot(rows)) == SnapshotImport(nodes=held[0] - 1, edges=held[1])


def test_import_snapshot_refuses_a_row_a_read_would_reject_before_writing():
    g, _ = _filled()
    run(g.preferences.create("person:ann", "employer", "company:acme"))
    run(g.decisions.create("Join Acme", steps=[ANN_ACME], actor_entity="person:ann"))
    run(g.entities.create("Anna", "Person"))
    run(g.relations.create("person:anna", "KNOWS", "company:acme", event_time=utc(2099, 1)))
    run(g.entities.merge("person:ann", "person:anna"))
    run(_ops.store_embeddings(g.store, g.namespace, {"person:ann": ("k", [0.5, 2.0])}))
    rows = _rows(g)
    back = _graph()
    cases = [
        (L_CHUNK, "text", 123, "a string"),
        (L_CHUNK, "text", None, "a string"),
        (L_CHUNK, "index", "first", "a whole number"),
        (L_CHUNK, "end_offset", "9", "a whole number"),
        (L_ENTITY, "created_at", "yesterday", "an ISO 8601 date or time"),
        (L_ENTITY, "aliases", ["Ann", 5], "a list of strings"),
        (L_ENTITY, "external_ids_json", '{"crm": 5}', "a JSON object of strings"),
        (L_ENTITY, "history_json", [], "the text of a JSON array"),
        (L_EVIDENCE, "values_json", "[]", "a JSON object"),
        (L_EVIDENCE, "confidence", "high", "a number"),
        (L_SOURCE, "source_id", 5, "a string"),
        (L_SOURCE_VERSION, "replaced_at", "soon", "an ISO 8601 date or time"),
        (L_SOURCE_VERSION, "applied_json", "{", "the text of a JSON object"),
        (L_SOURCE_VERSION, "replacements_json", "{}", "a JSON array of objects"),
        (L_MERGE, "note", 5, "a string"),
        (L_MERGE, "matched_json", "[5]", "a JSON array of strings"),
        (L_MERGE, "confidence", "high", "a number"),
        (L_MERGE_ENTRY, "kind", "other", "'source' or 'rewrite'"),
        (L_MERGE_ENTRY, "value_json", '{"kind": "relation"}', "a JSON object with a kind and an id"),
        (L_SCHEDULE, "ids", None, "a JSON object of strings"),
        (L_SOURCE_VERSION, "replacements_json", "[5]", "a JSON array of objects"),
        (L_SOURCE_VERSION, "applied_json", '{"a": NaN}', "the text of a JSON object"),
        (L_MERGE, "undo_json", '{"a": NaN}', "the text of a JSON object"),
        (L_ENTITY, "history_json", "[NaN]", "the text of a JSON array"),
        (L_STEP, "order", None, "a whole number"),
        (L_PROFILE, "subject_entity", 5, "a string"),
        (L_EMBEDDING, "vector", ["a"], "a list of numbers"),
        (L_SCHEDULE, "m209901", "x", "a whole number up to 1000000"),
        (L_SCHEDULE, "m209901", 2**53, "a whole number up to 1000000"),
        (L_MERGE, "rewrite_entries", 1_000_001, "a whole number up to 1000000"),
        (L_MERGE, "source_entries", 2**53, "a whole number up to 1000000"),
        (L_ENTITY, "relevance", float("nan"), "a finite number"),
        ("WORKS_AT", "relevance", float("inf"), "a finite number"),
        (L_TRACE, "title", 5, "a string"),
        ("WORKS_AT", "certified_by", 5, "a string"),
        ("PREFERS", "strength", "strong", "a finite number"),
        (L_TRACE, "status", "paused", None),
    ]
    for kind, name, value, holds in cases:
        i = next(i for i, r in enumerate(rows) if kind in (r.get("label"), r.get("type")))
        row = rows[i]
        what = f"{kind} {row['kind']} {row['props']['id']!r}"
        bad = [*rows[:i], {**row, "props": {**row["props"], name: value}}, *rows[i + 1 :]]
        with pytest.raises(ValidationError) as err:
            run(back.import_snapshot(bad))
        problem = f"{what} whose {name} is not {holds}" if holds else f"a malformed {what} that reads would reject"
        assert (str(err.value), err.value.code, err.value.field) == (
            f"snapshot row {i} holds {problem}; nothing was written",
            "invalid_argument",
            "snapshot",
        )
    assert _rows(back)[1:] == [END]
    assert run(back.import_snapshot(rows)).edges == rows[-1]["edges"]
    assert json.dumps(_rows(back)[1:], sort_keys=True) == json.dumps(rows[1:], sort_keys=True)


@pytest.mark.skipif(not (SQLITE or KUZU), reason="a server store does not take an object or a mixed list as a property")
def test_import_snapshot_takes_values_that_reads_convert():
    g, _ = _filled()
    run(g.entities.create("Anna", "Person"))
    run(g.entities.merge("person:ann", "person:anna"))
    run(_ops.store_embeddings(g.store, g.namespace, {"person:ann": ("k", [float("nan"), float("inf")])}))
    rows = _rows(g)
    back = _graph()
    run(back.import_snapshot(rows))
    assert json.dumps(_rows(back)[1:], sort_keys=True) == json.dumps(rows[1:], sort_keys=True)
    for row in rows[1:-1]:
        props = row["props"]
        props.update({key: str(props[key]) for key in ("index", "seq", "revision") if key in props})
        if row.get("label") == L_MERGE:
            props["confidence"] = str(props["confidence"])
        if row.get("label") == L_EMBEDDING:
            props["vector"] = [None, "1", 2]
        if row.get("label") == L_EVIDENCE:
            props["end_offset"] = 2**53
        props.update({key: json.loads(props[key]) for key in ("properties_json", "matched_json") if key in props})
    converted = _graph()
    run(converted.import_snapshot(rows))
    assert _view(converted, instant()) == _view(back, instant())


def test_import_snapshot_refuses_a_schema_a_read_would_reject_before_writing():
    g, _ = _filled()
    rows = _rows(g)
    at = next(i for i, row in enumerate(rows) if row.get("label") == L_SCHEMA)
    back = fresh_graph()
    for document in ("{", "[]", '{"entities": 5}'):
        bad = [*rows[:at], {**rows[at], "props": {"id": L_SCHEMA, "schema_json": document}}, *rows[at + 1 :]]
        with pytest.raises(ValidationError, match=f"row {at} holds a malformed GraphSchema node 'GraphSchema'") as err:
            run(back.import_snapshot(bad))
        assert (err.value.code, err.value.field) == ("invalid_argument", "snapshot")
    assert _rows(back)[1:] == [END]


def test_cli_import_snapshot_fails_on_a_file_cut_at_a_line(capsys, tmp_path):
    g, _ = _filled()
    path = tmp_path / "graph.jsonl"
    cli(g, ["export", "snapshot", "--allow-inconsistent", str(path)], capsys)
    lines = path.read_text(encoding="utf-8").splitlines()
    assert json.loads(lines[-1]) == _rows(g)[-1]
    cut = tmp_path / "cut.jsonl"
    cut.write_text("\n".join(lines[:5]) + "\n", encoding="utf-8")
    back = _graph()
    with pytest.raises(ValidationError, match="it may be cut off; nothing was written"):
        cli(back, ["import", "snapshot", str(cut)], capsys)
    assert _rows(back)[1:] == [END]


async def _stored(store, ns):
    """Count the nodes of each label and the edges of each label pair the store holds for a namespace.

    @param store (Any): the graph store.
    @param ns (str): namespace.
    @return (dict[str, int]): the nonzero counts by label or label pair.
    """
    counts = {label: await store.count_nodes_in_ns(ns, label) for label in LABELS}
    for (a, b, _current), n in (await store.count_edge_versions_in_ns(ns)).items():
        counts[f"{a}->{b}"] = counts.get(f"{a}->{b}", 0) + n
    return {key: n for key, n in counts.items() if n}


def test_drop_namespace_deletes_a_populated_graph_and_leaves_other_namespaces(capsys):
    g, since = _filled()
    kept, _ = _filled()
    run(g.entities.delete("company:globex"))
    held = run(_stored(g.store, g.namespace))
    labels = {L_ENTITY, L_SOURCE, L_SOURCE_VERSION, L_CHUNK, L_EVIDENCE, L_MERGE, L_TOMBSTONE, L_SCHEMA}
    assert labels | {f"{L_ENTITY}->{L_ENTITY}"} <= held.keys()
    assert run(g.diff(since)).entities_deleted
    other = (run(kept.export_snapshot(allow_inconsistent=True)), run(_stored(kept.store, kept.namespace)))
    rows = run(g.export_snapshot(allow_inconsistent=True))
    nodes = sum(row.kind == "node" for row in rows)
    assert run(g.drop_namespace()).nodes == nodes
    assert run(_stored(g.store, g.namespace)) == {}
    assert _rows(g)[1:] == [END]
    assert run(g.diff(since)).entities_deleted == []
    assert (run(kept.export_snapshot(allow_inconsistent=True)), run(_stored(kept.store, kept.namespace))) == other
    assert [n.namespace for n in run(g.namespaces()) if n.namespace in (g.namespace, kept.namespace)] == [
        kept.namespace
    ]
    run(g.import_snapshot(rows))
    assert run(g.export_snapshot(allow_inconsistent=True)) == rows
    assert cli(g, ["drop-namespace", "--yes"], capsys)["nodes"] == nodes
    assert run(_stored(g.store, g.namespace)) == {}
    run(g.insert.facts({"entities": ENTITIES}))
    held = run(_stored(g.store, g.namespace))
    assert held.pop("WriteGeneration") >= 1
    held.pop("EntityKey", None)
    assert held == {L_ENTITY: 2, L_SCHEMA: 1}
    with pytest.raises(ValidationError, match="^drop-namespace needs --yes to drop the namespace") as err:
        cli(g, ["drop-namespace"], capsys)
    assert err.value.field == "yes"


def test_drop_namespace_dry_run_counts_each_kind_and_writes_nothing(capsys, monkeypatch):
    g, _ = _filled()
    run(g.entities.delete("company:globex"))
    pref = run(g.preferences.create("person:ann", "employer", "company:acme"))
    run(g.preferences.update(pref.id, strength=0.5))
    run(g.decisions.create("Pick Acme", outcome_entity="company:acme"))
    held = run(_stored(g.store, g.namespace))
    counts = {
        "namespace": g.namespace,
        "nodes": sum(
            n for key, n in held.items() if "->" not in key and key not in ("WriteGeneration", "EdgeKey", "EntityKey")
        ),
        "entities": held[L_ENTITY],
        "relations": 1,
        "relation_history": held[f"{L_ENTITY}->{L_ENTITY}"] - 1,
        "preferences": 1,
        "preference_history": 1,
        "decisions": 1,
        "sources": held[L_SOURCE],
        "source_versions": held[L_SOURCE_VERSION],
        "passages": held[L_CHUNK],
        "tombstones": held[L_TOMBSTONE],
        "has_schema": True,
    }
    other = SelfGraph(g.store, namespace=g.namespace + "_other")
    run(other.insert.facts({"entities": ENTITIES, "relations": [works_at("acme")]}))
    with monkeypatch.context() as patch:
        patch.setattr(g.store, "count_nodes_by_ns", lambda *a, **kw: pytest.fail("global node count"))
        patch.setattr(g.store, "count_edges_by_ns", lambda *a, **kw: pytest.fail("global edge count"))
        preview = run(g.drop_namespace(dry_run=True, confirm=g.namespace))
    assert preview.model_dump() == {**counts, "dry_run": True}
    assert cli(g, ["drop-namespace", "--dry-run"], capsys) == {**counts, "dry_run": True}
    assert run(_stored(g.store, g.namespace)) == held
    assert run(g.drop_namespace()).model_dump() == {**preview.model_dump(), "dry_run": False}
    assert run(other.drop_namespace()).relations == 1
    assert run(_stored(g.store, g.namespace)) == {}


def test_drop_namespace_confirm_must_name_the_active_namespace(capsys, monkeypatch):
    g = _graph()
    run(g.insert.facts({"entities": ENTITIES}))
    held = run(_stored(g.store, g.namespace))
    for call in (
        lambda: run(g.drop_namespace(confirm="other")),
        lambda: run(g.drop_namespace(dry_run=True, confirm="other")),
        lambda: cli(g, ["drop-namespace", "--yes", "--confirm", "other"], capsys),
    ):
        with pytest.raises(ValidationError) as err:
            call()
        assert (str(err.value), err.value.code, err.value.field) == (
            f"confirm 'other' does not match the active namespace {g.namespace!r}; nothing was dropped",
            "invalid_argument",
            "confirm",
        )
    with pytest.raises(ValidationError) as err:
        run(g.drop_namespace(dry_runn=True))
    assert (str(err.value), err.value.code) == (
        "unknown option 'dry_runn' for drop_namespace; did you mean 'dry_run'? (valid options: dry_run, confirm)",
        "unknown_key",
    )
    with pytest.raises(ValidationError, match="^dry_run must be a boolean, got string$"):
        run(g.drop_namespace(dry_run="yes"))
    with pytest.raises(ValidationError, match="^confirm must be a string, got number$"):
        run(g.drop_namespace(confirm=1))
    assert run(_stored(g.store, g.namespace)) == held

    class Terminal:
        def __init__(self, line):
            self.line = line

        def isatty(self):
            return True

        def readline(self):
            return self.line

    monkeypatch.setattr("sys.stdin", Terminal("other\n"))
    with pytest.raises(ValidationError, match="^confirm 'other' does not match"):
        cli(g, ["drop-namespace", "--yes"], capsys)
    assert f"type the namespace name to drop {g.namespace!r}: " in capsys.readouterr().err
    assert run(_stored(g.store, g.namespace)) == held
    monkeypatch.setattr("sys.stdin", Terminal(f"{g.namespace}\n"))
    assert cli(g, ["drop-namespace", "--yes"], capsys)["entities"] == 2
    assert run(_stored(g.store, g.namespace)) == {}


def test_a_strict_graph_without_a_schema_takes_the_one_in_the_snapshot():
    g, _ = _filled()
    rows = _rows(g)
    strict = SelfGraph(store=g.store, namespace=f"{g.namespace}-strict", schema_mode="strict")
    bare = [row for row in rows if row.get("label") != L_SCHEMA]
    bare[-1] = {**bare[-1], "nodes": bare[-1]["nodes"] - 1}
    with pytest.raises(ValidationError) as caught:
        run(strict.import_snapshot(bare))
    assert caught.value.code == "schema_required"
    at = next(i for i, row in enumerate(rows) if row.get("label") == L_SCHEMA)
    held = rows[at]["props"]
    for props in ({"id": L_SCHEMA}, {**held, "schema_json": None}, {**held, "id": "other"}):
        with pytest.raises(ValidationError) as caught:
            run(strict.import_snapshot([*rows[:at], {**rows[at], "props": props}, *rows[at + 1 :]]))
        assert caught.value.code == "schema_required"
    assert _rows(SelfGraph(store=g.store, namespace=strict.namespace))[1:] == [END]
    run(strict.import_snapshot(rows))
    assert strict.schema == g.schema
    with pytest.raises(ValidationError) as caught:
        run(strict.insert.facts({"entities": [{"type": "Planet", "name": "Mars"}]}))
    assert caught.value.code == "schema_violation"


def test_a_graph_stores_its_schema_again_after_another_graph_drops_the_namespace():
    g = _graph()
    run(g.insert.facts({"entities": ENTITIES}))
    run(SelfGraph(store=g.store, namespace=g.namespace).drop_namespace())
    run(g.insert.facts({"entities": ENTITIES}))
    later = SelfGraph(store=g.store, namespace=g.namespace)
    run(later.initialize())
    assert later.schema == g.schema


def test_migrate_sends_a_sqlite_source_to_the_local_hydradb_node(capsys, monkeypatch, tmp_path):
    from selfgraph import runtime

    (tmp_path / "app" / ".git").mkdir(parents=True)
    for key in ("HOME", "USERPROFILE", "PATH"):
        monkeypatch.setenv(key, str(tmp_path))
    monkeypatch.chdir(tmp_path / "app")
    sqlite = runtime._default_store_path("sqlite")
    assert main(["--store", "sqlite", "entity", "create", "--name", "Ann", "--type", "Person"]) == 0
    capsys.readouterr()
    assert main(["migrate"]) == 1
    assert capsys.readouterr().err.startswith(
        "error[store_not_started]: no HydraDB node is running for this project at bolt://127.0.0.1:"
    )
    folder = runtime._default_store_path("hydradb")
    assert os.path.exists(sqlite) and not os.path.exists(os.path.join(folder, "migrated"))


def _sqlite_node(monkeypatch, tmp_path):
    from selfgraph import runtime
    from selfgraph.stores import _local

    class Node(SQLiteStore):
        def __init__(self, folder, start=False, **scope):
            os.makedirs(folder, exist_ok=True)
            super().__init__(os.path.join(folder, "node.sqlite"))
            self.folder, self.port = folder, 7687

    (tmp_path / "app" / ".git").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.chdir(tmp_path / "app")
    monkeypatch.setattr(_local, "LocalHydraDBStore", Node)
    folder = runtime._default_store_path("hydradb")
    return runtime._default_store_path("sqlite"), os.path.join(folder, "node.sqlite"), os.path.join(folder, "migrated")


def _fill(path, ns, *, delete=False):
    g = SelfGraph(store=SQLiteStore(path), namespace=ns)
    entity = run(g.entities.create("Ann", "Person"))
    if delete:
        run(g.entities.delete(entity.id))
    run(g.close())


def _held(path, namespaces):
    g = SelfGraph(store=SQLiteStore(path))
    try:
        return [
            ns
            for ns in namespaces
            if len(run(SelfGraph(store=g.store, namespace=ns).export_snapshot(allow_inconsistent=True))) > 2
        ]
    finally:
        run(g.close())


def test_migrate_drops_what_an_interrupted_copy_wrote_into_the_node(capsys, monkeypatch, tmp_path):
    source, node, marker = _sqlite_node(monkeypatch, tmp_path)
    for ns in ("a", "b", "c"):
        _fill(source, ns)
    _fill(source, "gone", delete=True)
    real = SelfGraph.import_snapshot

    async def interrupted(self, rows):
        written = await real(self, rows)
        if self.namespace == "b":
            raise KeyboardInterrupt
        return written

    monkeypatch.setattr(SelfGraph, "import_snapshot", interrupted)
    assert main(["migrate"]) == 130
    assert _held(node, ["a", "b", "c"]) == [] and not os.path.exists(marker)
    monkeypatch.setattr(SelfGraph, "import_snapshot", real)
    capsys.readouterr()
    assert main(["migrate"]) == 0
    out, err = capsys.readouterr()
    assert [n["namespace"] for n in json.loads(out)["namespaces"]] == ["a", "b", "c"]
    assert err == "note: namespace 'gone' holds only deletion records, so migrate skips it\n"
    assert _held(node, ["a", "b", "c"]) == ["a", "b", "c"] and os.path.exists(marker)


def test_migrate_refuses_a_node_namespace_holding_only_deletion_records(capsys, monkeypatch, tmp_path):
    source, node, marker = _sqlite_node(monkeypatch, tmp_path)
    _fill(source, "a")
    _fill(node, "a", delete=True)
    assert main(["migrate"]) == 2
    assert capsys.readouterr().err.startswith(
        "error[invalid_argument]: cannot migrate into 'bolt://127.0.0.1:7687': it already holds data in 'a'; drop "
        "each with selfgraph --store hydradb --namespace NAME drop-namespace --yes, or pass --to with a new SQLite file"
    )
    assert _held(node, ["a"]) == ["a"] and not os.path.exists(marker)


def test_migrate_copies_into_the_store_the_settings_name_and_only_the_given_namespace(capsys, monkeypatch, tmp_path):
    source, node, marker = _sqlite_node(monkeypatch, tmp_path)
    for ns in ("a", "b", "c"):
        _fill(source, ns)
    server = str(tmp_path / "server.sqlite")
    _fill(server, "keep")
    store = ["--store", "sqlite", "--uri", server]
    real = SelfGraph.import_snapshot

    async def interrupted(self, rows):
        written = await real(self, rows)
        if self.namespace == "b":
            raise KeyboardInterrupt
        return written

    monkeypatch.setattr(SelfGraph, "import_snapshot", interrupted)
    assert main([*store, "migrate", "--from", source]) == 130
    assert _held(server, ["a", "b", "c", "keep"]) == ["keep"]
    monkeypatch.setattr(SelfGraph, "import_snapshot", real)
    capsys.readouterr()
    assert main([*store, "--namespace", "b", "migrate", "--from", source]) == 0
    copied = json.loads(capsys.readouterr().out)
    assert (copied["to"], [n["namespace"] for n in copied["namespaces"]]) == (server, ["b"])
    assert main([*store, "--namespace", "b", "migrate", "--from", source]) == 2
    assert f"cannot migrate into {server!r}: it already holds data in 'b'; drop each there" in (
        err := capsys.readouterr().err
    )
    assert "or copy one into a new namespace with selfgraph export snapshot and import snapshot" in err
    monkeypatch.setenv("SELFGRAPH_STORE", "sqlite")
    monkeypatch.setenv("SELFGRAPH_NAMESPACE", "zz")
    assert main(["--uri", server, "migrate", "--from", source]) == 2
    assert "the graph to migrate has no namespace 'zz'; it holds 'a', 'b', 'c'" in capsys.readouterr().err
    assert main(["--uri", server, "--namespace", "a", "migrate", "--from", source]) == 0
    assert _held(server, ["a", "b", "c", "keep"]) == ["a", "b", "keep"]
    assert not os.path.exists(node) and not os.path.exists(marker)
    capsys.readouterr()
    assert main(["migrate", "--from", source, "--to", str(tmp_path / "x.sqlite")]) == 2
    assert capsys.readouterr().err.startswith(
        "error[invalid_argument]: cannot pass both --store and --to to migrate; --store copies into the store it "
        "names and --to into a file, so drop one"
    )


def test_migrate_copies_a_schema_only_namespace_reports_entities_and_refuses_a_kuzu_target(capsys, tmp_path):
    source = str(tmp_path / "src.sqlite")
    _fill(source, "team")
    typed = SelfGraph(store=SQLiteStore(source), namespace="typed", schema={"entities": [{"name": "Person"}]})
    run(typed.entities.create("Bo", "Person"))
    rows = [
        r
        for r in run(typed.export_snapshot(allow_inconsistent=True))
        if r.kind == "snapshot" or getattr(r, "label", "") == "GraphSchema"
    ]
    run(typed.drop_namespace(confirm="typed"))
    run(typed.import_snapshot([*rows, {"kind": "end", "nodes": 1, "edges": 0}]))
    run(typed.close())
    held = str(tmp_path / "held.sqlite")
    other = SelfGraph(store=SQLiteStore(held), namespace="typed", schema={"entities": [{"name": "Place"}]})
    run(other.entities.create("Rome", "Place"))
    stored = [
        r
        for r in run(other.export_snapshot(allow_inconsistent=True))
        if getattr(r, "label", "GraphSchema") == "GraphSchema"
    ]
    run(other.drop_namespace(confirm="typed"))
    run(other.import_snapshot([stored[0], stored[1], {"kind": "end", "nodes": 1, "edges": 0}]))
    run(other.close())
    for flags in (["--store", "sqlite", "--uri", held], []):
        target = [] if flags else ["--to", held]
        assert main([*flags, "migrate", "--from", source, *target]) == 2
        assert f"cannot migrate into {held!r}: it already holds data" in capsys.readouterr().err
    for target in ("copy.kuzu", "copy.ladybug"):
        assert main(["migrate", "--from", source, "--to", str(tmp_path / target)]) == 2
        assert "migrate writes a SQLite file, or a LadybugDB file with --to-store ladybug" in capsys.readouterr().err
        assert not os.path.exists(tmp_path / target)
    assert main(["migrate", "--from", source, "--to", str(tmp_path / "copy.sqlite")]) == 0
    copied = json.loads(capsys.readouterr().out)["namespaces"]
    assert [(n["namespace"], n["entities"], n["relations"]) for n in copied] == [("team", 1, 0), ("typed", 0, 0)]
    back = SelfGraph(store=SQLiteStore(str(tmp_path / "copy.sqlite")), namespace="typed")
    run(back.initialize())
    assert back.schema is not None and [t.name for t in back.schema.entities] == ["Person"]
    run(back.close())


def test_migrate_refuses_to_copy_the_store_file_into_itself(capsys, monkeypatch, tmp_path):
    source, node, marker = _sqlite_node(monkeypatch, tmp_path)
    _fill(source, "default")
    before = (sorted(os.listdir(os.path.dirname(source))), Path(source).read_bytes())
    os.symlink(source, tmp_path / "app" / "link.sqlite")
    monkeypatch.setenv("SELFGRAPH_STORE", "sqlite")
    home = "~" + source.removeprefix(str(tmp_path))
    for args in (["migrate"], ["--uri", "link.sqlite", "migrate", "--from", home]):
        capsys.readouterr()
        assert main(args) == 2
        err = capsys.readouterr().err
        assert err.startswith(
            f"error[invalid_argument]: cannot migrate {source!r} into itself; pass --uri with another store, or "
            "--from with the file to copy"
        )
        assert "field: uri" in err
    assert (sorted(os.listdir(os.path.dirname(source))), Path(source).read_bytes()) == before
    assert _held(source, ["default"]) == ["default"] and not os.path.exists(node) and not os.path.exists(marker)


def test_migrate_reads_one_later_namespace_of_a_kuzu_file_read_in_a_child_process(capsys, tmp_path):
    from selfgraph import KuzuStore
    from selfgraph.runtime import _copy_graph

    pytest.importorskip("kuzu")
    kuzu, target = str(tmp_path / "graph.kuzu"), str(tmp_path / "graph.sqlite")
    for ns, entities in (("one", ENTITIES[:1]), ("two", ENTITIES)):
        g = SelfGraph(store=KuzuStore(kuzu), namespace=ns)
        run(g.insert.facts({"entities": entities}))
        run(g.close())
    copied = run(_copy_graph(kuzu, SQLiteStore(target), target, "", "two", shared=True))
    assert [(n["namespace"], n["nodes"]) for n in copied] == [("two", 2)]
    assert _held(target, ["one", "two"]) == ["two"]


def test_migrate_copies_every_namespace_of_one_store_into_another(tmp_path):
    from selfgraph import migrate

    source, target = str(tmp_path / "a.sqlite"), str(tmp_path / "b.sqlite")
    for ns in ("one", "two"):
        g = SelfGraph(store=SQLiteStore(source), namespace=ns)
        run(g.insert.facts({"entities": ENTITIES}))
        run(g.close())
    copied = run(migrate(SQLiteStore(source), SQLiteStore(target)))
    counts = {"nodes": 2, "edges": 0, "entities": 2, "relations": 0}
    assert copied == [{"namespace": "one", **counts}, {"namespace": "two", **counts}]
    with pytest.raises(ValidationError) as err:
        run(migrate(SQLiteStore(source), SQLiteStore(target)))
    assert str(err.value) == (
        "cannot migrate into 'SQLiteStore': it already holds data in 'one', 'two'; drop each there first, or copy "
        "into another store"
    )


def test_migrate_copies_a_namespace_whose_name_a_new_one_could_not_have(capsys, monkeypatch, tmp_path):
    source, target = str(tmp_path / "graph.sqlite"), str(tmp_path / "copy.sqlite")
    hidden = "te\u200bam"
    monkeypatch.setattr("selfgraph.client.namespace_problem", lambda value: None)
    g = SelfGraph(store=SQLiteStore(source), namespace=hidden)
    run(g.entities.create("Ann", "Person"))
    run(g.close())
    monkeypatch.undo()
    assert main(["migrate", "--from", source, "--to", target]) == 0
    assert [(n["namespace"], n["entities"]) for n in json.loads(capsys.readouterr().out)["namespaces"]] == [(hidden, 1)]


def test_migrate_copies_a_kuzu_graph_with_its_history_into_a_new_sqlite_file(capsys, monkeypatch, tmp_path):
    pytest.importorskip("kuzu")
    kuzu, target = str(tmp_path / "graph.kuzu"), str(tmp_path / "graph.sqlite")
    spec = {"schema": WORKS_AT_SPEC, "contradiction": "supersede"}
    g, held = _filled(SelfGraph(store=KuzuStore(kuzu), namespace="team", **spec))
    before = _view(g, held)
    other = SelfGraph(store=KuzuStore(kuzu), namespace="other")
    run(other.insert.facts({"entities": ENTITIES}))
    run(other.close())
    run(g.close())
    assert main(["migrate", "--from", kuzu, "--to", target]) == 0
    copied = json.loads(capsys.readouterr().out)
    assert (copied["from"], copied["to"]) == (kuzu, target)
    assert [(n["namespace"], n["edges"]) for n in copied["namespaces"]] == [("other", 0), ("team", 4)]
    back = SelfGraph(store=SQLiteStore(target), namespace="team", **spec)
    assert _view(back, held) == before
    run(back.close())
    assert main(["migrate", "--from", kuzu, "--to", target]) == 2
    err = capsys.readouterr().err
    assert f"cannot migrate into {target!r}: it already holds data" in err and "field: to" in err
    monkeypatch.setenv("SELFGRAPH_URI", kuzu)
    assert main(["--uri", kuzu, "migrate", "--from", kuzu, "--to", str(tmp_path / "again.sqlite")]) == 0
    assert json.loads(capsys.readouterr().out)["to"] == str(tmp_path / "again.sqlite")
    copy = str(tmp_path / "copy.sqlite")
    assert main(["migrate", "--from", target, "--to", copy]) == 0
    assert [(n["namespace"], n["edges"]) for n in json.loads(capsys.readouterr().out)["namespaces"]] == [
        ("other", 0),
        ("team", 4),
    ]
    missing = str(tmp_path / "none.kuzu")
    fresh = str(tmp_path / "fresh.sqlite")
    assert main(["migrate", "--from", missing, "--to", fresh]) == 2
    assert f"there is no Kuzu or SQLite graph at {missing!r}" in capsys.readouterr().err
    assert not (tmp_path / "fresh.sqlite").exists()


def _stated(person, value, *titles):
    subject, chosen = f"person:{person.lower()}", f"tool:{value.lower()}"
    pref = {"subject_entity": subject, "stance": "preference", "key": "editor", "value_entity": chosen}
    return {
        "entities": [{"type": "Person", "name": person}, {"type": "Tool", "name": value}],
        "preferences": [pref],
        "decisions": [{"title": title, "actor_entity": subject} for title in titles],
    }


def test_migrate_records_the_evidence_0_3_0_left_out_so_an_edited_note_retires_what_it_stated(capsys, tmp_path):
    source, target = str(tmp_path / "old.sqlite"), str(tmp_path / "new.sqlite")
    g = SelfGraph(store=SQLiteStore(source))
    for text in ("Ann picked Vim", "Ann picked Vim today"):
        run(g.insert.text(text, source_id="ann.md", facts=_stated("Ann", "Vim", "Use Vim"), replace_source=True))
    run(g.insert.text("Bob likes Vim", source_id="bob.md", facts=_stated("Bob", "Vim")))
    run(g.insert.text("Bob on Vim", source_id="talk.md", facts={"entities": _stated("Bob", "Vim")["entities"]}))
    run(g.entities.create("Nano", "Tool"))
    run(g.preferences.create("person:ann", "editor", "tool:nano"))
    kept = {p.id: (p.subject_entity, p.value_entity) for p in run(g.preferences.list()).items}
    decision = run(g.decisions.list()).items[0].id
    for fact in (*kept, decision):
        run(g.store.delete_nodes_by("default", L_EVIDENCE, equals={"target_id": fact}))
    run(g.close())

    assert main(["migrate", "--from", source, "--to", target]) == 0
    g = SelfGraph(store=SQLiteStore(target))
    recorded = {}
    for row in _rows(g):
        if row.get("label") == L_EVIDENCE and row["props"]["target_id"] in (*kept, decision):
            recorded.setdefault(row["props"]["target_id"], []).append(row["props"]["source_id"])
    vim = next(pid for pid, ends in kept.items() if ends == ("person:ann", "tool:vim"))
    assert recorded == {vim: ["ann.md"] * 2, decision: ["ann.md"] * 2}
    for source_id in ("ann.md", "bob.md"):
        run(g.insert.text("Nothing now", source_id=source_id, facts={}, replace_source=True))
    left = {(p.subject_entity, p.value_entity) for p in run(g.preferences.list()).items}
    assert left == {("person:ann", "tool:nano"), ("person:bob", "tool:vim")}
    assert run(g.decisions.get(decision)).status == "reversed"
    run(g.close())


def test_migrated_decision_stays_until_no_current_note_may_state_it(capsys, tmp_path):
    source, target = str(tmp_path / "old.sqlite"), str(tmp_path / "new.sqlite")
    g = SelfGraph(store=SQLiteStore(source))
    vim = _stated("Ann", "Vim", "Use Vim")
    shared = {"decisions": [{"title": "Use tabs", "status": "active"}]}
    changed = {"decisions": [{"title": "Use tabs", "status": "completed"}]}
    notes = [
        ("old.md", {"entities": vim["entities"]}),
        ("ann.md", {**vim, "decisions": [*vim["decisions"], *shared["decisions"]]}),
    ]
    for source_id, facts in (*notes, ("b.md", {**vim, "decisions": [*vim["decisions"], *changed["decisions"]]})):
        run(g.insert.text(f"Note {source_id}", source_id=source_id, facts=facts, replace_source=True))
    decisions = [d.id for d in run(g.decisions.list()).items]
    for fact in decisions:
        run(g.store.delete_nodes_by("default", L_EVIDENCE, equals={"target_id": fact}))
    run(g.close())

    assert main(["migrate", "--from", source, "--to", target]) == 0
    g = SelfGraph(store=SQLiteStore(target))
    left = []
    for source_id in ("ann.md", "b.md"):
        run(g.insert.text("Nothing now", source_id=source_id, facts={}, replace_source=True))
        left.append({run(g.decisions.get(fact)).status for fact in decisions})
    assert left == [{"completed"}, {"reversed"}]
    run(g.close())


def test_migrate_names_a_kuzu_file_another_process_holds_as_locked(capsys, monkeypatch, tmp_path):
    from selfgraph import KuzuStore, runtime

    pytest.importorskip("kuzu")
    kuzu, target = str(tmp_path / "graph.kuzu"), str(tmp_path / "graph.sqlite")
    g = SelfGraph(store=KuzuStore(kuzu), namespace="team")
    run(g.insert.facts({"entities": ENTITIES}))
    run(g.close())
    code = "import kuzu, sys; db = kuzu.Database(sys.argv[1]); print('held', flush=True); sys.stdin.read()"
    holder = subprocess.Popen(
        [sys.executable, "-c", code, kuzu], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
    )
    real_open = open

    def open_like_windows(file, mode="r", *args, **kwargs):
        if file == kuzu and "b" in mode:
            raise PermissionError(13, "Permission denied")
        return real_open(file, mode, *args, **kwargs)

    try:
        assert holder.stdout.readline() == "held\n"
        monkeypatch.setattr(runtime, "open", open_like_windows, raising=False)
        assert main(["migrate", "--from", kuzu, "--to", target]) == 1
        assert capsys.readouterr().err.startswith("error[store_locked]: could not open Kuzu database")
    finally:
        holder.stdin.close()
        holder.wait()
    assert not os.path.exists(target)


def test_migrate_into_an_empty_sqlite_file_leaves_it_empty_when_the_copy_fails(capsys, monkeypatch, tmp_path):
    pytest.importorskip("kuzu")
    kuzu, target = str(tmp_path / "graph.kuzu"), str(tmp_path / "graph.sqlite")
    for ns in ("one", "two"):
        g = SelfGraph(store=KuzuStore(kuzu), namespace=ns)
        run(g.insert.facts({"entities": ENTITIES}))
        run(g.close())
    ready = SelfGraph(store=SQLiteStore(target))
    run(ready.initialize())
    run(ready.close())
    real = SelfGraph.import_snapshot

    async def fail_on_two(self, rows):
        if self.namespace == "two":
            raise RuntimeError("disk full")
        return await real(self, rows)

    monkeypatch.setattr(SelfGraph, "import_snapshot", fail_on_two)
    assert main(["migrate", "--from", kuzu, "--to", target]) == 1
    assert "RuntimeError: disk full" in capsys.readouterr().err
    monkeypatch.undo()
    empty = SelfGraph(store=SQLiteStore(target))
    assert run(empty.namespaces()) == []
    run(empty.close())
    assert sorted(p.name for p in tmp_path.iterdir() if p.name.startswith("graph.sqlite")) == ["graph.sqlite"]
    assert main(["migrate", "--from", kuzu, "--to", target]) == 0
    assert [n["namespace"] for n in json.loads(capsys.readouterr().out)["namespaces"]] == ["one", "two"]


def test_snapshot_keeps_real_target_labels_when_ids_repeat_across_labels():
    from selfgraph._snapshot import snapshot_rows

    nodes = {
        "Profile": [{"id": "p", "ns": "sq"}, {"id": "x", "ns": "sq"}],
        "Source": [{"id": "x", "ns": "sq"}],
    }
    edges = [
        {"type": "KNOWS", "from_id": "p", "to_id": "x", "props": {"id": "e1"}},
    ]

    class Reader:
        async def match_nodes(self, ns, label, *, order_by="id", id_gt=None, skip=0, limit=1000, **kw):
            rows = [n for n in nodes.get(label, []) if id_gt is None or n["id"] > id_gt]
            return rows[skip : skip + limit]

        async def match_edges(self, ns, *, from_label, to_label=None, **kw):
            if from_label != "Profile":
                return []
            if to_label == "Profile":
                return edges
            if to_label == "Source":
                return [{"type": "CITES", "from_id": "p", "to_id": "x", "props": {"id": "e2"}}]
            return edges

    rows = run(snapshot_rows(Reader(), "sq"))
    edge_rows = [(r.type, r.to_label) for r in rows if r.kind == "edge"]
    assert edge_rows == [("KNOWS", "Profile"), ("CITES", "Source")]


def test_export_snapshot_pages_nodes_by_keyset_not_offset(monkeypatch):
    g = fresh_graph("snapshotpaging")
    run(g.insert.facts({"entities": [{"type": "Person", "name": f"P{i}"} for i in range(600)]}))
    skips = []
    real = g.store.match_nodes

    async def counting(ns, label, **kwargs):
        if kwargs.get("skip"):
            skips.append(label)
        return await real(ns, label, **kwargs)

    monkeypatch.setattr(g.store, "match_nodes", counting)
    rows = run(g.export_snapshot(allow_inconsistent=True))
    assert skips == []
    assert rows[-1].kind == "end" and rows[-1].nodes >= 600


def test_migrate_closes_an_open_target_when_the_source_cannot_be_read(monkeypatch, tmp_path):
    from selfgraph import StoreError, migrate

    source, target = SQLiteStore(str(tmp_path / "a.sqlite")), SQLiteStore(str(tmp_path / "b.sqlite"))
    run(target.initialize())

    async def broken(label):
        raise RuntimeError("source failed")

    monkeypatch.setattr(source, "count_nodes_by_ns", broken)
    with pytest.raises(RuntimeError, match="source failed"):
        run(migrate(source, target))
    with pytest.raises(StoreError) as closed:
        run(target.node_exists("ns", L_ENTITY, "x"))
    assert closed.value.code == "store_closed"


ALICE_BOB = {
    "entities": [{"type": "Person", "name": "Alice", "properties": {"role": "eng"}}, {"type": "Person", "name": "Bob"}],
    "relations": [
        {"from_entity": "person:alice", "type": "KNOWS", "to_entity": "person:bob", "properties": {"since": 2020}}
    ],
}
ALICE_BOB_ID = relation_id("person:alice", "KNOWS", "person:bob")
LATER = {
    "entities": [{"type": "Person", "name": "Alice", "properties": {"role": "lead"}}],
    "relations": [
        {"from_entity": "person:alice", "type": "KNOWS", "to_entity": "person:bob", "properties": {"since": 2021}}
    ],
}


class _PlainStore(SQLiteStore):
    read_snapshot = None


def _clients(kind, tmp_path):
    if kind == "kuzu":
        pytest.importorskip("kuzu")
    opener = KuzuStore if kind == "kuzu" else SQLiteStore
    path = str(tmp_path / f"race.{kind}")
    exporter = SelfGraph(store=opener(":memory:" if kind == "memory" else path))
    writer = SelfGraph(store=exporter.store if kind == "memory" else opener(path))
    run(writer.insert.facts(ALICE_BOB))
    return exporter, writer


def _export_while(monkeypatch, exporter, write, export=None):
    """Export, letting another task write after the node scan and before the first edge read."""
    kind = type(exporter.store)
    real = kind.match_edges

    async def race():
        scanned = asyncio.Event()

        async def writer():
            await scanned.wait()
            await write()

        task = asyncio.ensure_future(writer())

        async def after_a_write(self, *args, **kwargs):
            if not scanned.is_set():
                scanned.set()
                await asyncio.wait({task}, timeout=0.5)
            return await real(self, *args, **kwargs)

        monkeypatch.setattr(kind, "match_edges", after_a_write)
        try:
            rows = await (export or exporter.export_snapshot)()
        finally:
            monkeypatch.setattr(kind, "match_edges", real)
        await task
        return rows

    return run(race())


@pytest.mark.parametrize("kind", ["sqlite", "memory", "kuzu"])
def test_export_snapshot_reads_one_committed_state_while_another_client_writes(monkeypatch, tmp_path, kind):
    exporter, writer = _clients(kind, tmp_path)
    writes = [
        lambda: writer.insert.facts(LATER),
        lambda: writer.relations.create("person:alice", "KNOWS", "person:carol", placeholders=True),
    ]
    for write, held in zip(writes, [("eng", 2020, 1), ("lead", 2021, 1)], strict=True):
        rows = _export_while(monkeypatch, exporter, write)
        back = SelfGraph(store=SQLiteStore(":memory:"))
        run(back.import_snapshot(rows))
        role = run(back.entities.get("person:alice")).properties["role"]
        since = run(back.relations.get(ALICE_BOB_ID)).properties["since"]
        assert (role, since, len(run(back.relations.list()).items)) == held
    assert run(exporter.entities.get("person:alice")).properties["role"] == "lead"
    assert len(run(exporter.relations.list()).items) == 2


@pytest.mark.parametrize("after", [False, True])
@pytest.mark.parametrize("kind", ["memory", "kuzu"])
def test_an_export_started_inside_a_write_on_another_store_still_reads_one_state(monkeypatch, tmp_path, kind, after):
    exporter, writer = _clients(kind, tmp_path)

    async def export():
        ended = asyncio.Event()

        async def later():
            await ended.wait()
            return await exporter.export_snapshot()

        async with SQLiteStore(":memory:").transaction():
            if not after:
                return await exporter.export_snapshot()
            task = asyncio.ensure_future(later())
        ended.set()
        return await task

    back = SelfGraph(store=SQLiteStore(":memory:"))
    run(back.import_snapshot(_export_while(monkeypatch, exporter, lambda: writer.insert.facts(LATER), export)))
    role = run(back.entities.get("person:alice")).properties["role"]
    assert (role, run(back.relations.get(ALICE_BOB_ID)).properties["since"]) == ("eng", 2020)


@pytest.mark.parametrize("kind", ["memory", "kuzu"])
def test_a_write_inside_a_write_on_another_store_stays_out_of_a_running_export(monkeypatch, tmp_path, kind):
    exporter, writer = _clients(kind, tmp_path)

    async def write():
        async with SQLiteStore(":memory:").transaction():
            await writer.insert.facts(LATER)

    back = SelfGraph(store=SQLiteStore(":memory:"))
    run(back.import_snapshot(_export_while(monkeypatch, exporter, write)))
    role = run(back.entities.get("person:alice")).properties["role"]
    assert (role, run(back.relations.get(ALICE_BOB_ID)).properties["since"]) == ("eng", 2020)
    assert run(exporter.entities.get("person:alice")).properties["role"] == "lead"


@pytest.mark.parametrize("kind", ["memory", "kuzu"])
def test_an_export_inside_a_write_on_the_same_store_is_refused(tmp_path, kind):
    g, writer = _clients(kind, tmp_path)

    async def export(**options):
        async with writer.store.transaction():
            return await asyncio.ensure_future(g.export_snapshot(**options))

    with pytest.raises(StoreError, match="inside a write on the same store; export after the write ends") as raised:
        run(export())
    assert (raised.value.code, raised.value.field) == ("inconsistent_snapshot", "allow_inconsistent")
    assert run(export(allow_inconsistent=True))[-1].edges == run(g.export_snapshot())[-1].edges == 1


def test_two_writes_that_each_export_the_other_store_end_with_a_conflict(monkeypatch):
    monkeypatch.setattr("selfgraph.stores._cypher._NESTED_WAIT", 0.2)
    first, second = SelfGraph(store=SQLiteStore(":memory:")), SelfGraph(store=SQLiteStore(":memory:"))
    for g in (first, second):
        run(g.insert.facts({"entities": ENTITIES}))

    async def cross():
        ready = [asyncio.Event(), asyncio.Event()]

        async def write(mine, other, at):
            async with mine.store.transaction():
                ready[at].set()
                await ready[1 - at].wait()
                return await other.export_snapshot()

        return await asyncio.gather(write(first, second, 0), write(second, first, 1), return_exceptions=True)

    ended = run(cross())
    assert "write_conflict" in [getattr(one, "code", None) for one in ended]
    assert run(first.export_snapshot())[-1].nodes == run(second.export_snapshot())[-1].nodes == 2


def test_a_write_during_a_failed_in_memory_export_is_kept(monkeypatch):
    store = SQLiteStore(":memory:")
    g = SelfGraph(store=store)
    run(g.insert.facts({"entities": ENTITIES}))

    async def fail(*_args, **_kwargs):
        await store.upsert_node("default", "Entity", "person:late", {"id": "person:late", "name": "Late"})
        raise RuntimeError("stopped")

    with monkeypatch.context() as patch, pytest.raises(RuntimeError, match="stopped"):
        patch.setattr(SQLiteStore, "match_edges", fail)
        run(g.export_snapshot())
    assert run(store.get_node("default", "Entity", "person:late"))["name"] == "Late"


def test_a_raw_cypher_write_waits_for_a_running_snapshot_export(monkeypatch, tmp_path):
    exporter, writer = _clients("kuzu", tmp_path)
    rows = _export_while(monkeypatch, exporter, lambda: writer.run_cypher("MATCH ()-[r:R]->() DELETE r"))
    assert rows[-1].edges == 1
    assert run(exporter.export_snapshot())[-1].edges == 0


def test_export_snapshot_refuses_a_store_that_cannot_read_one_state_unless_allowed(tmp_path):
    g = SelfGraph(store=_PlainStore(str(tmp_path / "plain.sqlite")))
    run(g.insert.facts({"entities": ENTITIES}))
    with pytest.raises(StoreError, match="_PlainStore cannot export a snapshot from one committed state") as raised:
        run(g.export_snapshot())
    assert (raised.value.code, raised.value.field) == ("inconsistent_snapshot", "allow_inconsistent")
    with pytest.raises(ValidationError, match="allow_inconsistent must be a boolean"):
        run(g.export_snapshot(allow_inconsistent="yes"))
    assert run(g.export_snapshot(allow_inconsistent=True))[-1].nodes == 2
    copied = run(migrate(g.store, SQLiteStore(str(tmp_path / "copy.sqlite"))))
    assert [(c["namespace"], c["nodes"]) for c in copied] == [("default", 2)]


def test_cli_export_snapshot_keeps_the_last_backup_when_the_export_or_its_write_fails(capsys, tmp_path, monkeypatch):
    g = SelfGraph(store=_PlainStore(str(tmp_path / "plain.sqlite")))
    run(g.insert.facts({"entities": ENTITIES}))
    folder = tmp_path / "backups"
    folder.mkdir()
    backup = folder / "backup.jsonl"
    backup.write_text("last good backup\n", encoding="utf-8")
    with pytest.raises(StoreError, match="from one committed state"):
        run(dispatch(g, build_parser().parse_args(["export", "snapshot", str(backup)])))

    def disk_full(*args):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(os, "fsync", disk_full)
    with pytest.raises(ValidationError, match="cannot write the snapshot to .*: No space left on device"):
        run(dispatch(g, build_parser().parse_args(["export", "snapshot", "--allow-inconsistent", str(backup)])))
    monkeypatch.undo()
    assert backup.read_text(encoding="utf-8") == "last good backup\n"
    assert [p.name for p in folder.iterdir()] == ["backup.jsonl"]


@pytest.mark.skipif(os.name == "nt", reason="needs POSIX links and permissions")
def test_cli_export_snapshot_writes_through_a_link_and_keeps_the_permissions(capsys, monkeypatch, tmp_path):
    g = SelfGraph(store=SQLiteStore(str(tmp_path / "graph.sqlite")))
    run(g.insert.facts({"entities": ENTITIES}))
    folder = tmp_path / "backups"
    folder.mkdir()
    backup, link = folder / "backup.jsonl", folder / "latest.jsonl"
    backup.write_text("last good backup\n", encoding="utf-8")
    backup.chmod(0o640)
    link.symlink_to(backup)
    group = next((gid for gid in os.getgroups() if gid != os.getgid()), os.getgid())
    os.chown(backup, -1, group)
    before = backup.stat().st_ino
    assert cli(g, ["export", "snapshot", str(link)], capsys)["nodes"] == 2
    assert link.is_symlink() and stat.S_IMODE(backup.stat().st_mode) == 0o640
    assert backup.stat().st_ino != before and backup.stat().st_gid == group
    assert json.loads(backup.read_text(encoding="utf-8").splitlines()[-1]) == {"kind": "end", "nodes": 2, "edges": 0}
    run(dispatch(g, build_parser().parse_args(["export", "snapshot", "/dev/null"])))
    capsys.readouterr()
    assert sorted(p.name for p in folder.iterdir()) == ["backup.jsonl", "latest.jsonl"]
    if shutil.which("setfacl") and not subprocess.run(["setfacl", "-m", "u:0:r,g::-", backup]).returncode:
        assert stat.S_IMODE(backup.stat().st_mode) == 0o640
        assert cli(g, ["export", "snapshot", str(link)], capsys)["nodes"] == 2
        assert stat.S_IMODE(backup.stat().st_mode) == 0o600
        backup.chmod(0o640)
        subprocess.run(["setfacl", "-d", "-m", "u:0:r", folder], check=True)
        assert cli(g, ["export", "snapshot", str(link)], capsys)["nodes"] == 2
        assert stat.S_IMODE(backup.stat().st_mode) == 0o600
        subprocess.run(["setfacl", "-k", folder], check=True)
        subprocess.run(["setfacl", "-b", backup], check=True)
        backup.chmod(0o640)
    if group == os.getgid():
        return

    def refuse(*_):
        raise OSError(errno.EINVAL, "no such group here")

    monkeypatch.setattr("os.chown", refuse)
    capsys.readouterr()
    assert cli(g, ["export", "snapshot", str(link)], capsys)["nodes"] == 2
    assert stat.S_IMODE(backup.stat().st_mode) == 0o600
