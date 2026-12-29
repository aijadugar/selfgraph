from __future__ import annotations

import json
import posixpath
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from .._glob import Glob
from .._serde import _reject_json_constant
from ._ignore import translate

__all__ = ["CONFIG_FILES", "Projects", "extended", "names_code", "norm"]

CONFIG_FILES = {
    "tsconfig.json": ("typescript", "tsx", "javascript"),
    "jsconfig.json": ("typescript", "tsx", "javascript"),
    "package.json": ("typescript", "tsx", "javascript"),
    "pnpm-workspace.yaml": ("typescript", "tsx", "javascript"),
    "go.mod": ("go",),
    "Cargo.toml": ("rust",),
}
_TSCONFIGS = ("tsconfig.json", "jsconfig.json")
_MAX_PATTERNS = 500
_MAX_PATTERN = 256
_MAX_ENTRY = 256
_MAX_EXTENDS = 32
_BLANK = " \t\r"
_OUTPUT = re.compile(
    r"(?a)^[._]?(?:dist|build|built|out|output|lib|es\d{0,4}|esm"
    r"|esnext|mjs|module|cjs|commonjs|umd|bundle|compiled|release|types|typings)(?:[-_.].*)?$"
)
_BUILT = re.compile(r"(?:/index)?(?:\.d)?\.[cm]?[jt]sx?$")

_Find = Callable[[int, str], "str | None"]


@dataclass
class _Package:
    root: int
    dir: str
    data: dict
    lib: str = ""
    scopes: list[str] | None = None


def norm(path: str) -> str:
    """Collapse "." and ".." segments of a slash-separated path.

    @param path (str): the path.
    @return (str): the normalized path, "" for the root itself.
    """
    parts: list[str] = []
    for part in path.split("/"):
        if part in ("", "."):
            continue
        if part == ".." and parts and parts[-1] != "..":
            parts.pop()
        else:
            parts.append(part)
    return "/".join(parts)


def _json(text: str) -> object:
    """Parse a JSON file that may hold comments and trailing commas, as tsconfig.json does.

    @param text (str): the file text.
    @return (object): the parsed value, or None.
    """
    out: list[str] = []
    i, n = 0, len(text)
    while i < n:
        if text[i] == '"':
            j = i + 1
            while j < n and text[j] != '"':
                j += 2 if text[j] == "\\" else 1
            out.append(text[i : j + 1])
            i = j + 1
        elif text.startswith("//", i):
            i = n if text.find("\n", i) < 0 else text.find("\n", i)
        elif text.startswith("/*", i):
            i = n if text.find("*/", i) < 0 else text.find("*/", i) + 2
        else:
            out.append(text[i])
            i += 1
    try:
        return json.loads(re.sub(r"(?a),(\s*[}\]])", r"\1", "".join(out)), parse_constant=_reject_json_constant)
    except (ValueError, RecursionError):
        return None


def _object(text: str) -> dict:
    """Parse a JSON file that should hold an object.

    @param text (str): the file text.
    @return (dict): the object, empty when the file holds anything else.
    """
    data = _json(text)
    return data if isinstance(data, dict) else {}


def _crates(text: str) -> list[tuple[str, str]]:
    """Read the names a Cargo.toml gives its library crate and the file that is the crate's root.

    @param text (str): the Cargo.toml text.
    @return (list[tuple[str, str]]): (crate name as code writes it, root file) pairs, the package name first.
    """
    section, values = "", {}
    for line in text.split("\n"):
        head = re.match(r"(?a)^\s*\[([^\]]*)\]", line)
        found = re.match(r'(?a)^\s*(name|path)\s*=\s*"([^"]+)"', line)
        if head:
            section = head.group(1).strip()
        elif found and section in ("package", "lib"):
            values.setdefault((section, found.group(1)), found.group(2))
    lib = values.get(("lib", "path"), "src/lib.rs")
    names = [values.get(("package", "name")), values.get(("lib", "name"))]
    return [(name.replace("-", "_"), lib) for name in dict.fromkeys(n for n in names if n)]


def _module_path(text: str) -> str:
    """Read the module path a go.mod declares.

    @param text (str): the go.mod text.
    @return (str): the module path, or "" when it declares none.
    """
    for line in text.split("\n"):
        found = re.match(r"(?a)^\s*module\s+(\S+)", line)
        if found:
            return found.group(1).strip('"`')
    return ""


def names_code(name: str, text: str) -> bool:
    """Tell whether a go.mod or Cargo.toml names something imports can go through, or is a workspace that need not.

    @param name (str): the file name.
    @param text (str): the file text.
    @return (bool): True for a module path, a crate name, or a Cargo workspace, and for every other project file.
    """
    if name == "go.mod":
        return bool(_module_path(text))
    return name != "Cargo.toml" or bool(_crates(text)) or re.search(r"(?m)^[ \t]*\[workspace\]", text) is not None


def _listed(raw: str) -> str | None:
    """Read one scalar of a YAML list: plain, or quoted without escapes.

    @param raw (str): the text after the dash.
    @return (str | None): the value, or None when it is anything else.
    """
    raw = raw.strip(_BLANK)
    if raw[:1] in ("'", '"'):
        end = raw.find(raw[0], 1)
        rest = raw[end + 1 :]
        value = raw[1:end]
        plain = end > 0 and "\\" not in value and (not rest or (rest[0] in _BLANK and rest.strip(_BLANK)[0] == "#"))
        return value if plain else None
    value = raw.replace("\t", " ").partition(" #")[0].strip(_BLANK)
    if not value or value[0] in "#&|>%@`[]{}," or value.startswith("- ") or value.endswith(":") or ": " in value:
        return None
    return value


def _pnpm(text: str) -> list[str]:
    """Read the packages list of a pnpm-workspace.yaml written one "- pattern" to a line.

    @param text (str): the file text.
    @return (list[str]): the patterns, empty when any part of the list is written another way.
    """
    out: list[str] = []
    inside = False
    for raw in text.split("\n"):
        line = raw.strip(_BLANK)
        if not line or line.startswith("#"):
            continue
        if not inside:
            key, _, rest = raw.partition(":")
            inside = key in ("packages", '"packages"', "'packages'") and rest.strip(_BLANK)[:1] in ("", "#")
        elif line.startswith(("- ", "-\t")):
            value = _listed(line[1:])
            if value is None:
                return []
            out.append(value)
        elif raw[0] in _BLANK or line == "-":
            return []
        else:
            break
    return out


def _workspace(name: str, text: str) -> tuple[list[Glob], list[Glob]]:
    """Read the packages a package.json or pnpm-workspace.yaml names as matchers of package.json paths below it.

    @param name (str): the file name.
    @param text (str): the file text.
    @return (tuple[list[Glob], list[Glob]]): the patterns that add packages and the ones that exclude them; both empty
        past the bounds on their number and length.
    """
    if name == "package.json":
        held = _object(text).get("workspaces")
        held = held.get("packages") if isinstance(held, dict) else held
        patterns = [p for p in held if isinstance(p, str)] if isinstance(held, list) else []
    else:
        patterns = _pnpm(text)
    if len(patterns) > _MAX_PATTERNS or any(len(p) > _MAX_PATTERN for p in patterns):
        return [], []
    keep: list[Glob] = []
    drop: list[Glob] = []
    for pattern in patterns:
        out = pattern.startswith("!")
        path = norm(f"{pattern[1:] if out else pattern}/package.json")
        try:
            (drop if out else keep).append(Glob(translate(path)))
        except ValueError:
            return [], []
    return keep, drop


def extended(path: str, text: str) -> list[str]:
    """The files inside the root that a tsconfig.json extends by a relative path.

    @param path (str): the file's path relative to the root.
    @param text (str): the file text.
    @return (list[str]): their paths relative to the root, in the order they apply.
    """
    held = _object(text).get("extends")
    out: list[str] = []
    for value in held if isinstance(held, list) else [held]:
        if isinstance(value, str) and value.startswith(("./", "../")):
            full = norm(f"{posixpath.dirname(path)}/{value}")
            if not full.startswith(".."):
                out.append(full if full.endswith(".json") else full + ".json")
    return out


def _literals(value: object, types: bool) -> list[str]:
    """The paths an exports entry spells out, through any nesting of conditions and lists.

    @param value (object): the entry.
    @param types (bool): whether to list the paths under a "types" condition instead of the others.
    @return (list[str]): the paths, in document order.
    """
    out: list[str] = []
    stack = [(value, False)]
    while stack:
        held, typed = stack.pop()
        if isinstance(held, dict):
            stack += [(v, typed or k == "types") for k, v in reversed(held.items())]
        elif isinstance(held, list):
            stack += [(v, typed) for v in reversed(held)]
        elif isinstance(held, str) and typed is types:
            out.append(held)
    return out


class Projects:
    def __init__(self, configs: list[dict[str, str]]) -> None:
        self.configs = configs
        self.near: dict[tuple[int, str, str], str | None] = {}
        self.options: dict[tuple[int, str], dict[str, Any]] = {}
        self.entries: dict[tuple[int, str, str], list[str]] = {}
        self.names: dict[str, dict[str, list[_Package]]] = {"package.json": {}, "go.mod": {}, "Cargo.toml": {}}
        for root, held in enumerate(configs):
            spaces = {
                path: _workspace(posixpath.basename(path), text)
                for path, text in held.items()
                if posixpath.basename(path) in ("package.json", "pnpm-workspace.yaml")
            }
            for path, text in held.items():
                base, name = posixpath.split(path)
                if name == "package.json":
                    data = _object(text)
                    scopes = self._scopes(path, spaces) if base else None
                    self._name(name, data.get("name"), _Package(root, base, data, scopes=scopes))
                elif name == "go.mod":
                    scopes = [base] if "testdata" in base.split("/") else None
                    self._name(name, _module_path(text), _Package(root, base, {}, scopes=scopes))
                elif name == "Cargo.toml":
                    for crate, lib in _crates(text):
                        self._name(name, crate, _Package(root, base, {}, lib))
        self.sizes = {kind: sorted({len(name) for name in held}, reverse=True) for kind, held in self.names.items()}

    def _name(self, kind: str, name: object, package: _Package) -> None:
        """Enter a package under the name its project file gives it.

        @param kind (str): the project file's name.
        @param name (object): the package name; anything but a non-empty string is left out.
        @param package (_Package): the package.
        @return (None): nothing.
        """
        if isinstance(name, str) and name:
            self.names[kind].setdefault(name, []).append(package)

    def _scopes(self, path: str, spaces: dict[str, tuple[list[Glob], list[Glob]]]) -> list[str]:
        """The folders whose workspace names a package.

        @param path (str): the package.json path relative to the root.
        @param spaces (dict[str, tuple[list[Glob], list[Glob]]]): each workspace file's patterns, by path.
        @return (list[str]): the folders, relative to the root.
        """
        out: list[str] = []
        base = posixpath.dirname(path)
        while base:
            base = posixpath.dirname(base)
            rel = path[len(base) + 1 :] if base else path
            for name in ("package.json", "pnpm-workspace.yaml"):
                keep, drop = spaces.get(posixpath.join(base, name), ([], []))
                if any(g.fullmatch(rel) for g in keep) and not any(g.fullmatch(rel) for g in drop):
                    out.append(base)
        return out

    def _nearest(self, root: int, folder: str, names: tuple[str, ...]) -> str | None:
        """The closest folder at or above one that holds a project file.

        @param root (int): the root's position.
        @param folder (str): the folder, relative to the root.
        @param names (tuple[str, ...]): the project file names to look for.
        @return (str | None): the folder that holds one, or None.
        """
        trail: list[str] = []
        here: str | None = folder
        while here is not None and (root, here, names[0]) not in self.near:
            trail.append(here)
            if any(posixpath.join(here, name) in self.configs[root] for name in names):
                break
            here = posixpath.dirname(here) if here else None
        found = here if here is None else self.near.get((root, here, names[0]), here)
        self.near.update({(root, step, names[0]): found for step in trail})
        return found

    def candidates(self, kind: str, root: int, folder: str, text: str, sep: str, find: _Find) -> list[tuple[int, str]]:
        """The paths a module name maps to through one kind of project file.

        @param kind (str): "tsconfig", "package.json", "go.mod", or "Cargo.toml".
        @param root (int): the importing file's root.
        @param folder (str): the importing file's folder, relative to its root.
        @param text (str): the module name.
        @param sep (str): the language's module separator.
        @param find (_Find): the indexed file a path in a root stands for, or None.
        @return (list[tuple[int, str]]): (root index, path) pairs to try.
        """
        if kind == "tsconfig":
            return [(root, path) for path in self._aliases(root, folder, text)]
        out: list[tuple[int, str]] = []
        for package, rest in self._named(kind, root, folder, text, sep):
            if kind == "package.json":
                out += [(package.root, path) for path in self._entry(package, rest, find)]
            elif kind == "go.mod":
                full = norm(f"{package.dir}/{rest}")
                held = find(package.root, full) is not None
                if held and self._nearest(package.root, full, ("go.mod",)) == package.dir:
                    out.append((package.root, full))
            else:
                inner = posixpath.join(posixpath.dirname(package.lib), rest.replace("::", "/"))
                out.append(
                    (package.root, norm(f"{package.dir}/{inner if rest else posixpath.splitext(package.lib)[0]}"))
                )
        return out

    def _named(self, kind: str, root: int, folder: str, text: str, sep: str) -> list[tuple[_Package, str]]:
        """The packages whose name starts a module name, the longest name first. A file's own package wins over others
        of its name, and a name that several other packages share stands for none.

        @param kind (str): the project file's name.
        @param root (int): the importing file's root.
        @param folder (str): the importing file's folder.
        @param text (str): the module name.
        @param sep (str): the module separator.
        @return (list[tuple[_Package, str]]): each package with the rest of the module name.
        """
        out: list[tuple[_Package, str]] = []
        near = self._nearest(root, folder, (kind,))
        for size in self.sizes[kind]:
            if len(text) < size or text[size : size + len(sep)] not in ("", sep):
                continue
            held = self.names[kind].get(text[:size], [])
            seen = [p for p in held if p.root == root and p.dir == near] or [
                p
                for p in held
                if p.scopes is None
                or any(p.root != root or not s or f"{folder}/".startswith(s + "/") for s in p.scopes)
            ]
            if len({(p.root, p.dir) for p in seen}) > 1:
                break
            if seen:
                out.append((seen[0], text[size + len(sep) :]))
        return out

    def _aliases(self, root: int, folder: str, text: str) -> list[str]:
        """The paths a module name maps to through paths and baseUrl of the nearest tsconfig.json or jsconfig.json.

        @param root (int): the root's position.
        @param folder (str): the importing file's folder.
        @param text (str): the module name.
        @return (list[str]): the paths, relative to the root.
        """
        near = self._nearest(root, folder, _TSCONFIGS)
        if near is None:
            return []
        held = [path for path in (posixpath.join(near, name) for name in _TSCONFIGS) if path in self.configs[root]]
        options = self._options(root, held[0], 0)
        base, (paths, where) = options.get("base"), options.get("paths", ({}, ""))
        out: list[str] = []
        for pattern, targets in paths.items():
            head, star, tail = pattern.partition("*")
            if text == pattern or (star and text.startswith(head) and text.endswith(tail)):
                middle = text[len(head) : len(text) - len(tail)] if star else ""
                for target in targets if isinstance(targets, list) else []:
                    if isinstance(target, str):
                        out.append(norm(f"{where if base is None else base}/{target.replace('*', middle, 1)}"))
        return out if base is None else [*out, norm(f"{base}/{text}")]

    def _options(self, root: int, path: str, depth: int) -> dict[str, Any]:
        """The module options of a tsconfig.json, over those of the files it extends, the last one winning.

        An option a file states wins also when it is empty, and null takes back what an earlier file stated.

        @param root (int): the root's position.
        @param path (str): the file, relative to the root.
        @param depth (int): how many files extend it on the way here.
        @return (dict[str, Any]): of the stated options, "base", the baseUrl folder or None, and "paths", the paths and
            the folder of the file that states them.
        """
        key = (root, path)
        if key in self.options:
            return self.options[key]
        folder = posixpath.dirname(path)
        self.options[key] = {}
        text = self.configs[root][path]
        out: dict[str, Any] = {}
        for target in extended(path, text) if depth < _MAX_EXTENDS else []:
            if target in self.configs[root]:
                out |= self._options(root, target, depth + 1)
        options = _object(text).get("compilerOptions")
        if isinstance(options, dict):
            url, paths = options.get("baseUrl"), options.get("paths")
            if isinstance(url, str) or (url is None and "baseUrl" in options):
                out["base"] = None if url is None else norm(f"{folder}/{url}")
            if isinstance(paths, dict) or (paths is None and "paths" in options):
                out["paths"] = (paths or {}, folder)
        self.options[key] = out
        return out

    def _entry(self, package: _Package, rest: str, find: _Find) -> list[str]:
        """The file a package, or a path below it, stands for: the one its package.json names, or, when that is a built
        file outside the index, the one source file of the same name.

        @param package (_Package): the package.
        @param rest (str): the path below the package, or "".
        @param find (_Find): the indexed file a path in a root stands for, or None.
        @return (list[str]): the paths to try, relative to the package's root.
        """
        key = (package.root, package.dir, rest)
        if key not in self.entries:
            self.entries[key] = self._resolve_entry(package, rest, find)
        return self.entries[key]

    def _resolve_entry(self, package: _Package, rest: str, find: _Find) -> list[str]:
        """Compute what _entry returns.

        @param package (_Package): the package.
        @param rest (str): the path below the package, or "".
        @param find (_Find): the indexed file a path in a root stands for, or None.
        @return (list[str]): the paths to try, relative to the package's root.
        """

        def at(paths: list[str]) -> list[str]:
            """The distinct indexed files some paths of the package stand for.

            @param paths (list[str]): the paths, relative to the package.
            @return (list[str]): the files, relative to the root.
            """
            held = [find(package.root, norm(f"{package.dir}/{path}")) for path in paths]
            return list(dict.fromkeys(path for path in held if path is not None))

        def source(path: str) -> list[str]:
            """The files a path of the package stands for, or else the ones it may be built from.

            Those are what follows its output folder, such as dist or dist/esm, at the top of the package or in src, as
            a file or a folder's index.

            A folder that the import itself names is not an output folder, so its file is never taken for another's.

            @param path (str): the path, relative to the package.
            @return (list[str]): the files, relative to the root.
            """
            parts = [] if len(path) > _MAX_ENTRY or norm(path).startswith("..") else norm(path).split("/")
            found = at([path])
            while not found and parts[1:] and _OUTPUT.match(parts[0]) and parts[0] != rest.partition("/")[0]:
                parts = parts[1:]
                tail = "/".join(parts)
                stem = _BUILT.sub("", tail)
                found = at([tail, f"src/{tail}"]) or at([stem, f"src/{stem}"])
            return found

        exports = package.data.get("exports")
        if not isinstance(exports, dict) or not any(name.startswith(".") for name in exports):
            exports = {} if exports is None else {".": exports}
        name = f"./{rest}" if rest else "."
        if rest and name not in exports:
            starred = [key.partition("*") for key in exports]
            if any(star and name.startswith(head) and name.endswith(tail) for head, star, tail in starred):
                return []
            return at([rest])[:1] or at([f"src/{rest}"])
        shown = [_literals(exports.get(name), types) for types in (False, True)]
        if name in exports and not any(shown):
            return []
        fields = [] if rest else [[package.data.get(field)] for field in ("source", "module", "main")]
        groups = [*fields[:1], *shown, *fields[1:]]
        named = [[p for p in group if isinstance(p, str) and p] for group in groups]
        for group in named:
            found = {file for path in group for file in source(path)}
            if found:
                return list(found) if len(found) == 1 else []
        return [] if any(named) or rest else at(["index"]) or at(["src/index"])
