import json
import sys
from dataclasses import asdict
from pathlib import Path

from selfgraph.code._facts import assign_ids
from selfgraph.code._model import ProjectModel, SourceFile
from selfgraph.code._parse import parse_file
from selfgraph.code._resolve import resolve

_CASES = json.loads(Path(__file__).with_name("_quality_cases.json").read_text())


def _edges(case):
    """Resolve a shared source fixture. @param case (dict): fixture. @return (list): serialized edges."""
    files = [
        parse_file(SourceFile(0, path, path, "typescript" if path.endswith(".ts") else "python", text))
        for path, text in case["files"].items()
    ]
    project = ProjectModel(roots=["/quality"], names=[""], files=files)
    assign_ids(project)
    return [asdict(edge) for edge in resolve(project)]


if __name__ == "__main__" and "--emit" in sys.argv:
    print(json.dumps({case["name"]: _edges(case) for case in _CASES}, sort_keys=True))
    raise SystemExit(0)


import pytest  # noqa: E402
from helpers import KUZU, EmbeddedStore  # noqa: E402


@pytest.mark.parametrize("case", _CASES, ids=[case["name"] for case in _CASES])
def test_resolution_quality(case):
    """Check required and forbidden edges. @param case (dict): fixture. @return (None): nothing."""
    actual = {(edge["type"], edge["from_id"], edge["to_id"]) for edge in _edges(case)}
    assert set(map(tuple, case["required"])) <= actual
    assert not set(map(tuple, case["forbidden"])) & actual


@pytest.mark.skipif(not KUZU, reason="builds a KuzuStore")
def test_noop_batches_versions_without_evidence_churn(tmp_path, monkeypatch):
    """Check no-op work. @param tmp_path (Path): scratch. @param monkeypatch (Any): patcher. @return (None): nothing."""
    pytest.importorskip("tree_sitter_python")
    import asyncio
    import re

    from selfgraph import SelfGraph

    async def measure():
        root = tmp_path / "sources"
        root.mkdir()
        for index in range(12):
            (root / f"file{index}.py").write_text("def helper():\n    return 1\ndef use():\n    helper()\n")
        store = EmbeddedStore(str(tmp_path / "store"))
        graph = SelfGraph(store, namespace="quality")
        try:
            await graph.code.index(root)
            before = await store.match_nodes("quality", "Evidence", limit=10000)
            statements = []
            original = store._run

            async def counted(query, *args, **kwargs):
                """Count queries. @param query (str): statement. @return (Any): stored result."""
                statements.append(query)
                return await original(query, *args, **kwargs)

            monkeypatch.setattr(store, "_run", counted)
            result = await graph.code.index(root)
            measured = list(statements)
            assert all(file.status == "unchanged" and file.source_diff is None for file in result.files)
            assert len(measured) == 2
            assert not any(re.search(r"\b(?:MERGE|CREATE|SET|DELETE)\b", query) for query in measured)
            assert await store.match_nodes("quality", "Evidence", limit=10000) == before
        finally:
            await store.close()

    asyncio.run(measure())
