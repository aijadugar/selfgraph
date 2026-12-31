from __future__ import annotations

import logging
import shutil
from datetime import datetime, timezone

import pytest
from helpers import fresh_graph, run
from test_code_at_commit import commit, git, repository
from test_code_incremental import tree

from selfgraph import SelfGraph, SQLiteStore, ValidationError
from selfgraph import _ops as ops_mod
from selfgraph._serde import L_CODE_INDEX
from selfgraph.code import _cache as cache_mod
from selfgraph.code import _index as index_mod

pytest.importorskip("tree_sitter_python")


def _spy(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    seen, real = [], index_mod.parse_file
    monkeypatch.setattr(index_mod, "parse_file", lambda s: (seen.append(s.source_id), real(s))[1])
    return seen


def _src(v: int) -> dict[str, str]:
    return {"a.py": f"def h(x):\n    return x + {v}\n", "b.py": f"from a import h\n\ndef m():\n    return h({v})\n"}


def test_cache_lifecycle_races_and_save_errors(tmp_path, monkeypatch, caplog):
    repo, db_dir = tree(tmp_path / "r", {**_src(1), "d.txt": "x\n"}), tmp_path / "db"
    db_dir.mkdir()
    db = str(db_dir / "g.sqlite")
    g1 = SelfGraph(SQLiteStore(db), namespace="cb", schema={"entities": [{"name": "Note"}]})
    g2 = SelfGraph(SQLiteStore(db), namespace="cb")
    parsed, real_tx = _spy(monkeypatch), g1._in_tx

    def idx(**kw):
        parsed.clear()
        return run(g1.code.index(str(repo), **kw))

    def live_a():
        return [n.entity.id for n in run(g1.neighbors("file:a.py", direction="out")).neighbors]

    async def race_tx(mode: str, fn, *, bump: bool = True):
        if (mode == "fail") == bump:
            return await real_tx(fn, bump=bump)
        monkeypatch.setattr(g1, "_in_tx", real_tx)
        if mode == "fail":
            raise RuntimeError("cache write failed")
        if mode == "between":
            res = await real_tx(fn, bump=bump)
            await g2.sources.retire("a.py")
            return res

        async def wrapped(tx):
            res, at = await fn(tx), datetime.now(timezone.utc)
            await ops_mod.retire_source(tx, g1.namespace, "a.py", at, at)
            await ops_mod.bump_write_generation(tx, g1.namespace)
            return res

        return await real_tx(wrapped, bump=bump)

    try:
        monkeypatch.setattr(cache_mod, "_CHUNK_CHARS", 16)
        first = idx()
        assert sorted(parsed) == ["a.py", "b.py"] and [f.status for f in first.files] == ["added", "added"]
        assert {p.name for p in db_dir.iterdir()} <= {"g.sqlite", "g.sqlite-wal", "g.sqlite-shm"}
        root = run(g1.store.get_node(g1.namespace, L_CODE_INDEX, L_CODE_INDEX))
        assert root and len(root["hash"]) == 64 and root["chunks"] >= 2
        with pytest.raises(ValidationError, match="code index exceeds 1 entities"):
            idx(limits={"entities": 1})
        cached = idx()
        assert parsed == [] and run(g2.code.index(str(repo))) == cached and parsed == []
        monkeypatch.setattr(cache_mod, "_CHUNK_CHARS", 32_768)
        run(g2.entities.create("n", "Note"))
        idx()
        assert sorted(parsed) == ["a.py", "b.py"]
        assert [r["id"] for r in run(g1.store.match_nodes(g1.namespace, L_CODE_INDEX))] == [L_CODE_INDEX]
        run(g1.store.delete_nodes(g1.namespace, L_CODE_INDEX, [L_CODE_INDEX]))
        assert idx() == cached and sorted(parsed) == ["a.py", "b.py"]
        rows = run(g1.export_snapshot(allow_inconsistent=True))
        assert all(getattr(r, "label", None) != L_CODE_INDEX for r in rows)
        assert run(g1.drop_namespace()).nodes == sum(r.kind == "node" for r in rows)
        for ver, mode in ((10, "between"), (20, "during")):
            run(g1.store.delete_nodes(g1.namespace, L_CODE_INDEX, [L_CODE_INDEX]))
            tree(repo, _src(ver))
            monkeypatch.setattr(g1, "_in_tx", lambda fn, *, bump=True, m=mode: race_tx(m, fn, bump=bump))
            idx()
            assert run(g1.store.get_node(g1.namespace, L_CODE_INDEX, L_CODE_INDEX)) is None
            if mode == "during":
                assert live_a() == []
            idx()
            assert sorted(parsed) == ["a.py", "b.py"] and live_a() == ["function:a.py:h"]
        monkeypatch.setattr(cache_mod, "_CHUNK_CHARS", 16)
        idx(ignore=["b.py"], remove_missing=False)
        real_match = g1.store.match_nodes

        async def overwrite_chunks(ns, label, **kw):
            if label == L_CODE_INDEX:
                monkeypatch.setattr(g1.store, "match_nodes", real_match)
                await g2.code.index(str(repo), ignore=["a.py"], remove_missing=False)
                parsed.clear()
            return await real_match(ns, label, **kw)

        monkeypatch.setattr(g1.store, "match_nodes", overwrite_chunks)
        res = idx(ignore=["b.py"], remove_missing=False)
        assert parsed == ["a.py"] and [f.path for f in res.files] == ["a.py"]
        tree(repo, _src(99))
        monkeypatch.setattr(g1, "_in_tx", lambda fn, *, bump=True: race_tx("fail", fn, bump=bump))
        with caplog.at_level(logging.WARNING, logger="selfgraph"):
            assert sorted(f.path for f in idx().files) == ["a.py", "b.py"]
        assert any("code.index cache save failed" in rec.message for rec in caplog.records)
    finally:
        run(g2.close())
        run(g1.close())


def test_invalidation_inputs_and_git(tmp_path, monkeypatch):
    base = {**_src(1), "tsconfig.json": '{"a":1}\n'}
    repo, g, parsed = tree(tmp_path / "r", base), fresh_graph("cm"), _spy(monkeypatch)

    def idx(c=g, p=repo, **kw):
        parsed.clear()
        return run(c.code.index(str(p), **kw)), len(parsed)

    assert idx()[1] == 2 and idx()[1] == 0
    for files, want in (
        ({"a.py": "def h(x):\n    return x + 10\n"}, 2),
        ({"tsconfig.json": '{"a":2}\n'}, 2),
        ({".gitignore": "*.log\n"}, 2),
        ({"c.py": "def c():\n    return 3\n"}, 3),
    ):
        tree(repo, files)
        assert idx()[1] == want and idx()[1] == 0
    assert idx(ignore=["b.py"])[1] == 2 and idx(ignore=["b.py"])[1] == 0
    (repo / "c.py").unlink()
    assert idx(remove_missing=False)[1] == 2
    rem, n = idx(remove_missing=True)
    statuses = {f.path: f.status for f in rem.files}
    assert (n, statuses, idx(remove_missing=True)[1]) == (
        2,
        {"a.py": "unchanged", "b.py": "unchanged", "c.py": "removed"},
        0,
    )
    tree(repo, {"note.py": "def taken():\n    return 0\n"})
    idx()
    run(g.insert.facts({"entities": [{"type": "Note", "name": "N"}], "relations": []}, source_id="note.py"))
    t1, nt1 = idx()
    assert nt1 == 3 and idx() == (t1, 0) and any(s.path == "note.py" and s.reason == "source_taken" for s in t1.skipped)
    (repo / "note.py").unlink()
    td, ntd = idx(remove_missing=True)
    assert ntd == 2 and idx(remove_missing=True) == (td, 0)
    assert any(s.path == "note.py" and s.reason == "source_taken" for s in td.skipped)
    if index_mod.available("javascript"):
        tree(repo, {"ctx.js": "export function help() { return 1; }\n"})
        idx()
        p1, np1 = idx(languages=["python"])
        assert np1 > 0 and idx(languages=["python"]) == (p1, 0)
    (scip := tmp_path / "idx.scip").write_bytes(b"\x0a\x04\x1a\x02/a")
    s1, ns1 = idx(scip=[scip])
    assert ns1 > 0 and idx(scip=[scip]) == (s1, 0) and any(n.code == "scip_unmatched" for n in s1.notices)
    scip.write_bytes(b"\x0a\x04\x1a\x02/b")
    assert idx(scip=[scip])[1] > 0 and idx()[1] > 0
    monkeypatch.setattr(cache_mod, "sdk_version", lambda: "9.9.9")
    assert idx()[1] > 0
    real_g = cache_mod.grammar_versions
    monkeypatch.setattr(
        cache_mod,
        "grammar_versions",
        lambda c=index_mod.available: [(k, "99" if k == "python" else v) for k, v in real_g(c)],
    )
    assert idx()[1] > 0
    if shutil.which("git") is not None:
        (git_dir := tmp_path / "git").mkdir()
        gr, gg = repository(git_dir), fresh_graph("cache-git")
        commit(gr, {"a.py": "def v1():\n    pass\n"}, "v1")
        tree(gr, {"a.py": "def v2():\n    pass\n"})
        assert idx(gg, gr)[1] == 1 and idx(gg, gr)[1] == 0
        git(gr, "add", ".")
        git(gr, "commit", "-qm", "v2")
        sha = git(gr, "rev-parse", "HEAD")
        assert idx(gg, gr)[1] == 1 and idx(gg, gr)[1] == 0
        monkeypatch.chdir(gr)
        out = [n.entity.id for n in run(gg.neighbors("file:a.py", direction="out", at_commit=sha)).neighbors]
        assert out == ["function:a.py:v2"]
