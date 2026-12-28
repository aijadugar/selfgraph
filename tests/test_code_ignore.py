import importlib.util
import io
import json
import shutil
import tarfile
import urllib.error
from pathlib import Path

import pytest

from selfgraph.code._ignore import ignored, parse_rules
from selfgraph.code._languages import LANGUAGES, language_for, tables

ROOT = Path(__file__).resolve().parents[1]


def verdict(text, path, is_dir=False, base=""):
    """Parse one ignore file and decide a single path against it.

    @param text (str): the ignore file content.
    @param path (str): the path relative to the root.
    @param is_dir (bool): whether the path is a directory.
    @param base (str): the directory the ignore file sits in.
    @return (bool): whether the path is ignored.
    """
    return ignored(parse_rules(text, base), path, is_dir)


@pytest.mark.parametrize(
    ("text", "path", "is_dir", "expected"),
    [
        ("*.log\n!keep.log", "a.log", False, True),
        ("*.log\n!keep.log", "deep/b.log", False, True),
        ("*.log\n!keep.log", "deep/keep.log", False, False),
        ("!keep.log\n*.log", "keep.log", False, True),
        ("/build", "build", True, True),
        ("/build", "src/build", True, False),
        ("src/gen", "src/gen", True, True),
        ("src/gen", "lib/src/gen", True, False),
        ("out/", "out", True, True),
        ("out/", "out", False, False),
        ("out/", "a/out", True, True),
        ("docs/**/*.md", "docs/a.md", False, True),
        ("docs/**/*.md", "docs/x/y/b.md", False, True),
        ("docs/**/*.md", "other/docs/a.md", False, False),
        ("**/tmp", "a/b/tmp", True, True),
        ("vendor/**", "vendor/a/b.js", False, True),
        ("vendor/**", "vendor", True, False),
        ("a/**/b", "a/b", False, True),
        ("a/**/b", "a/x/y/b", False, True),
        ("*.py", "pkg/mod.py", False, True),
        ("*", "a/b", False, True),
        ("?.py", "a.py", False, True),
        ("?.py", "ab.py", False, False),
        ("?.txt", "\U0001f600.txt", False, True),
        ("\ufeffvendor_stuff/\n*.log", "vendor_stuff", True, True),
        ("\ufeffvendor_stuff/\n*.log", "a.log", False, True),
    ],
)
def test_ignore_patterns_follow_gitignore_rules(text, path, is_dir, expected):
    assert verdict(text, path, is_dir) is expected


@pytest.mark.parametrize(
    ("text", "path", "expected"),
    [
        ("file[0-9].txt", "file3.txt", True),
        ("file[0-9].txt", "filex.txt", False),
        ("[!a]b", "cb", True),
        ("[!a]b", "ab", False),
        ("[^a]b", "ab", False),
        ("lib[!_]*", "lib/core.py", False),
        ("lib[!_]*", "libx", True),
        ("a[--0]b", "a/b", False),
        ("[]x]", "]", True),
        ("[a-]", "-", True),
        ("[\\]]", "]", True),
        ("[a&&b]", "&", True),
        ("[ab", "[ab", True),
        ("\\#hash", "#hash", True),
        ("\\!bang", "!bang", True),
        ("a\\*b", "a*b", True),
        ("a\\*b", "axb", False),
        ("trail\\ ", "trail ", True),
        ("trail  ", "trail", True),
        ("a.b", "axb", False),
        ("(x)+", "(x)+", True),
        ("# note\n\n  \nx\r", "x", True),
        ("# note", "# note", False),
    ],
)
def test_character_classes_escapes_and_comments(text, path, expected):
    assert verdict(text, path) is expected


def test_posix_classes_match_as_in_git():
    cases = [
        ("draft-[[:digit:]].md", "draft-1.md", True),
        ("draft-[[:digit:]].md", "draft-x.md", False),
        ("[[:alpha:]].md", "a.md", True),
        ("[[:upper:]]x", "Ax", True),
        ("[[:upper:]]x", "ax", False),
        ("[![:digit:]].md", "a.md", True),
        ("[![:digit:]].md", "1.md", False),
        ("[[:space:]]x", " x", True),
        ("[[:alnum:]_]", "_", True),
        ("[_[:xdigit:]]", "g", False),
        ("[[:punct:]]", "-", True),
        ("[[:digit:]-z]", "-", True),
        ("[[:digit:]-z]", "b", False),
        ("[[:alpha:]]", "é", False),
        ("[[:alpha:]]", "a]", False),
        ("[[:digit:]", "d]", False),
        ("[[:d]]", "d]", True),
        ("[a-[:digit:]]", "5]", False),
        ("[[:print:]]", "/", False),
    ]
    assert [(text, path, verdict(text, path)) for text, path, _ in cases] == cases


def test_patterns_that_never_compile_are_skipped():
    assert parse_rules("[[:nope:]]\n[[::]]x", "") == []
    assert parse_rules("[z-a]\n[a--b]\n/\n!\n", "") == []
    assert verdict("[z-a]\nx", "x") is True


def test_nested_rules_apply_below_their_base_and_the_last_match_wins():
    rules = parse_rules("*.tmp", "") + parse_rules("!keep.tmp\n/top.txt", "pkg")
    assert ignored(rules, "a.tmp", False) is True
    assert ignored(rules, "pkg/keep.tmp", False) is False
    assert ignored(rules, "keep.tmp", False) is True
    assert ignored(rules, "pkg/top.txt", False) is True
    assert ignored(rules, "pkg/sub/top.txt", False) is False
    assert ignored(rules, "top.txt", False) is False
    assert ignored(rules, "pkgx/keep.tmp", False) is True


def test_language_for_matches_the_last_extension_ignoring_case():
    assert language_for("app.PY")["id"] == "python"
    assert language_for("types.d.ts")["id"] == "typescript"
    assert language_for("View.TSX")["id"] == "tsx"
    assert language_for("kernel.cu")["id"] == "cpp"
    assert language_for("archive.tar.gz") is None
    assert language_for(".py") is None
    assert language_for("Makefile") is None


def test_tables_follow_a_shared_entry():
    assert tables("tsx") is LANGUAGES["typescript"]
    assert tables("python") is LANGUAGES["python"]


def _check_grammars():
    """Load scripts/check_grammars.py as a module.

    @return (ModuleType): the script module.
    """
    spec = importlib.util.spec_from_file_location("check_grammars", ROOT / "scripts" / "check_grammars.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_grammar_versions_match_the_table_in_both_packages(tmp_path):
    check = _check_grammars()
    assert check.pin_problems(ROOT) == []
    for rel in ("src/selfgraph/code/languages.json", "pyproject.toml", "typescript/package.json"):
        (tmp_path / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / rel, tmp_path / rel)
    pyproject = tmp_path / "pyproject.toml"
    version = LANGUAGES["go"]["grammar"]["version"]
    pyproject.write_text(
        pyproject.read_text("utf-8").replace(f'"tree-sitter-go=={version}"', '"tree-sitter-go==0.0.1"')
    )
    package = json.loads((tmp_path / "typescript/package.json").read_text("utf-8"))
    del package["peerDependencies"]["tree-sitter-go"]
    (tmp_path / "typescript/package.json").write_text(json.dumps(package))
    assert check.pin_problems(tmp_path) == [
        f"go: pyproject.toml code extra pins tree-sitter-go at 0.0.1, the table says {version}",
        f"go: package.json peerDependencies does not pin tree-sitter-go, the table says {version}",
    ]


def test_grammar_check_needs_both_registries_and_the_npm_wasm_file(monkeypatch):
    check = _check_grammars()
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w:gz") as tar:
        tar.addfile(tarfile.TarInfo("package/package.json"), io.BytesIO())
    grammar = {**LANGUAGES["go"]["grammar"], "version": "1.0.0"}
    pages = {
        "https://pypi.org/pypi/tree-sitter-go/1.0.0/json": b"{}",
        "https://registry.npmjs.org/tree-sitter-go/1.0.0": b'{"dist": {"tarball": "https://t/go.tgz"}}',
        "https://t/go.tgz": archive.getvalue(),
    }
    monkeypatch.setattr(check, "_get", pages.get)
    assert check.registry_problems("go", grammar) == ["go: npm tree-sitter-go 1.0.0 has no tree-sitter-go.wasm"]
    assert check.registry_problems("go", {**grammar, "version": "9.9.9"}) == [
        "go: PyPI has no tree-sitter-go 9.9.9",
        "go: npm has no tree-sitter-go 9.9.9",
    ]


def test_grammar_check_reports_a_registry_it_cannot_read(monkeypatch, capsys):
    check = _check_grammars()

    def refused(url):
        raise urllib.error.URLError("connection refused")

    monkeypatch.setattr(check, "_get", refused)
    assert check.main(["go"]) == 1
    assert capsys.readouterr().out.splitlines() == [
        "go: could not read the registries: <urlopen error connection refused>",
        "1 problem(s) in pins and the registries for go",
    ]
