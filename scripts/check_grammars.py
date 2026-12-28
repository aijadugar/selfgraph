#!/usr/bin/env python3
import io
import json
import re
import sys
import tarfile
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PIN = re.compile(r'"([A-Za-z0-9_.-]+)==([^";]+)"')


def grammars(root: Path) -> list[tuple[str, dict]]:
    """Read the grammar of every language in the table that has one.

    @param root (Path): the repository root.
    @return (list[tuple[str, dict]]): (language id, grammar) pairs.
    """
    table = json.loads((root / "src" / "selfgraph" / "code" / "languages.json").read_text("utf-8"))
    return [(lang["id"], lang["grammar"]) for lang in table["languages"] if lang.get("grammar")]


def pin_problems(root: Path) -> list[str]:
    """Compare each grammar version in the table with the code extra and the TypeScript package pins.

    @param root (Path): the repository root.
    @return (list[str]): one line per pin that is missing or differs.
    """
    pyproject = (root / "pyproject.toml").read_text("utf-8")
    block = re.search(r"^code = \[(.*?)^\]", pyproject, re.M | re.S)
    pins = {"pyproject.toml code extra": dict(PIN.findall(block.group(1) if block else ""))}
    package = json.loads((root / "typescript" / "package.json").read_text("utf-8"))
    for section in ("peerDependencies", "devDependencies"):
        pins[f"package.json {section}"] = package.get(section, {})
    out = []
    for language, grammar in grammars(root):
        for where, found in pins.items():
            name = grammar["pypi"] if where.startswith("pyproject") else grammar["npm"]
            got = found.get(name)
            if got != grammar["version"]:
                pinned = f"pins {name} at {got}" if got else f"does not pin {name}"
                out.append(f"{language}: {where} {pinned}, the table says {grammar['version']}")
    return out


def _get(url: str) -> bytes | None:
    """Fetch a URL.

    @param url (str): the URL.
    @return (bytes | None): the body, or None when the server answers 404.
    """
    try:
        with urllib.request.urlopen(url, timeout=60) as response:
            return response.read()
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return None
        raise


def registry_problems(language: str, grammar: dict) -> list[str]:
    """Check that PyPI and npm publish a grammar at its table version and that the npm package holds its wasm file.

    @param language (str): the language id.
    @param grammar (dict): the grammar entry from the table.
    @return (list[str]): one line per problem.
    """
    version = grammar["version"]
    out = []
    if _get(f"https://pypi.org/pypi/{grammar['pypi']}/{version}/json") is None:
        out.append(f"{language}: PyPI has no {grammar['pypi']} {version}")
    meta = _get(f"https://registry.npmjs.org/{grammar['npm']}/{version}")
    if meta is None:
        return [*out, f"{language}: npm has no {grammar['npm']} {version}"]
    tarball = _get(json.loads(meta)["dist"]["tarball"]) or b""
    with tarfile.open(fileobj=io.BytesIO(tarball), mode="r:gz") as archive:
        names = {name.split("/", 1)[-1] for name in archive.getnames()}
    if grammar["wasm"] not in names:
        out.append(f"{language}: npm {grammar['npm']} {version} has no {grammar['wasm']}")
    return out


def main(argv: list[str]) -> int:
    """Check grammar pins, and the registries for the languages named.

    @param argv (list[str]): language ids whose grammars to look up on PyPI and npm.
    @return (int): 0 when every check passes, 1 otherwise.
    """
    table = dict(grammars(ROOT))
    unknown = [language for language in argv if language not in table]
    if unknown:
        print(f"no grammar in the table for: {', '.join(unknown)}")
        return 1
    problems = pin_problems(ROOT)
    for language in argv:
        try:
            problems += registry_problems(language, table[language])
        except (OSError, tarfile.TarError) as exc:
            problems.append(f"{language}: could not read the registries: {exc}")
    for line in problems:
        print(line)
    checked = f"pins and the registries for {', '.join(argv)}" if argv else "pins"
    print(f"{len(problems)} problem(s) in {checked}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
