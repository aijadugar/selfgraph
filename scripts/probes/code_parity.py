#!/usr/bin/env python3
import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile

from _harness import REPO, fresh_graph


async def run_python(folder):
    """Index a folder with the Python SDK on a fresh Kuzu graph.

    @param folder (str): the folder to index.
    @return (dict): the entity and relation rows.
    """
    graph = fresh_graph()
    try:
        await graph.initialize()
        await graph.code.index(folder)
        entities = [[e.id, e.type, e.name] async for e in graph.entities.iterate()]
        relations = [
            [r.id, r.from_entity, r.type, r.to_entity, r.properties.get("resolution")]
            async for r in graph.relations.iterate()
        ]
    finally:
        await graph.close()
    return {"entities": entities, "relations": relations}


def run_typescript(folder):
    """Index a folder with the TypeScript SDK through vitest and read its rows.

    @param folder (str): the folder to index.
    @return (dict): the entity and relation rows.
    """
    with tempfile.TemporaryDirectory(prefix="code-parity-ts-") as scratch:
        out_file = os.path.join(scratch, "ts.json")
        env = {**os.environ, "CODE_PARITY_DIR": folder, "CODE_PARITY_OUT": out_file}
        proc = subprocess.run(
            [
                shutil.which("npx") or "npx",
                "vitest",
                "run",
                "--config",
                "vitest.probe.config.ts",
                "scripts/probes/code_parity.probe.ts",
            ],
            cwd=os.path.join(REPO, "typescript"),
            env=env,
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0 or not os.path.exists(out_file):
            sys.stderr.write(proc.stdout + proc.stderr)
            raise SystemExit("code parity probe: the TypeScript side failed")
        with open(out_file, encoding="utf-8") as handle:
            return json.load(handle)


def main(argv):
    """Index one folder with both SDKs and print the rows only one of them wrote.

    @param argv (list[str]): the folder to index, by default the code fixture.
    @return (int): 0 when both SDKs write the same rows, 1 otherwise.
    """
    folder = os.path.abspath(argv[0] if argv else os.path.join(REPO, "tests", "fixtures", "code"))
    py = asyncio.run(run_python(folder))
    ts = run_typescript(folder)
    diffs = 0
    for key in ("entities", "relations"):
        py_rows = {json.dumps(row, ensure_ascii=False) for row in py[key]}
        ts_rows = {json.dumps(row, ensure_ascii=False) for row in ts[key]}
        for side, only in (("python", py_rows - ts_rows), ("typescript", ts_rows - py_rows)):
            for row in sorted(only):
                print(f"only in {side} {key}: {row}")
            diffs += len(only)
    total = len(py["entities"]) + len(py["relations"])
    print(f"code parity probe: {diffs} row(s) differ, {total} Python rows in {folder}")
    return 1 if diffs else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
