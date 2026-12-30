import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _api_surface():
    """Load scripts/api_surface.py as a module.

    @return (ModuleType): the recorder module.
    """
    spec = importlib.util.spec_from_file_location("api_surface", ROOT / "scripts" / "api_surface.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_recorded_python_api_matches_the_code_and_names_what_changed(capsys, tmp_path, monkeypatch):
    api = _api_surface()
    assert api.main(["--check"]) == 0, capsys.readouterr().err
    lines = api.RECORD.read_text(encoding="utf-8").splitlines()
    assert "selfgraph.PgHydraDBStore: class()" in lines
    old = [line for line in lines if line.startswith("  .retrieve(self, query: str | None = None, *, entity_ids:")][0]
    stale = tmp_path / "api_python.txt"
    changed = old.replace("depth: int = 3", "depth: int = 2")
    stale.write_text("\n".join(changed if line == old else line for line in lines) + "\n")
    monkeypatch.setattr(api, "RECORD", stale)
    assert api.main(["--check"]) == 1
    err = capsys.readouterr().err
    assert err.splitlines() == [
        f"- {changed}",
        f"+ {old}",
        "the recorded API is stale; run python scripts/api_surface.py",
    ]
