#!/usr/bin/env python3
import argparse
import ast
import functools
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tokenize
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from io import BytesIO

REPO = os.environ.get("PRECHECK_REPO") or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

PY_TEST_GLOB = "tests/"
TS_TEST_SUFFIX = ".test.ts"
PY_CONF = "typescript/test/conformance/py_side.py"
TS_CONF = "typescript/test/conformance/ts_side.ts"
LIB_PY = "src/selfgraph/"
LIB_TS = "typescript/src/"
ERRORS_PY = "src/selfgraph/errors.py"
PYPROJECT = "pyproject.toml"
TS_PACKAGE = "typescript/package.json"
BARE_ERROR = "SelfGraphError without a code; raise the subclass whose code fits, or pass code= ({ code } in TypeScript)"
NEW_CODE = "use a listed code, or add it to ErrorCode and HINTS in both SDKs and to docs/errors.md"
TS_LITERAL = re.compile(r"""//[^\n]*|/\*.*?\*/|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`""", re.S)
TS_REGEX = r"(?:(?<=[(,=:\[!&|?{};>])|(?<=\breturn)|^)\s*/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\[\n])+/"
TS_BLANKED = re.compile(rf"{TS_LITERAL.pattern}|{TS_REGEX}", re.S | re.M)

PY_PRAGMAS = ("type:", "noqa", "pragma", "ruff:", "mypy:", "nosec", "pylint:")
TS_DIRECTIVES = (
    "biome-ignore",
    "@ts-",
    "eslint",
    "<reference",
    "v8 ignore",
    "c8 ignore",
    "prettier-ignore",
    "vite-ignore",
    "@vitest",
    "@__PURE__",
)
EM_DASH = "\u2014"
BOM = "\ufeff"

MAX_LINES = 1000
UNCOUNTED = re.compile(r"(package-lock\.json|\.lock|fixtures/api(_python|_classes|_types)?\.txt)$")
CONFORMANCE_SIGNALS = re.compile(
    r"\b(raise|throw|ValidationError|SelfGraphError|sorted|localeCompare|ORDER BY|order by"
    r"|min_count|max_count|json_iso|jsonIso|to_jsonable|toJsonable|parse_time|parseTime"
    r"|parse_json|parseJson|_tokens|expand_tokens|expandTokens|schema_forms|schemaForms"
    r"|from_tables|fromTables|NFKC|normalize|encode|decode|dumps|loads)\b"
    r"|code=|\{\s*code|error\[|\.sort\("
)


@dataclass
class Report:
    sections: list = field(default_factory=list)

    def add(self, name, status, lines):
        """Record one check's outcome.

        @param name (str): the check name.
        @param status (str): "pass", "warn", "fail", or "info".
        @param lines (list[str]): detail lines to print under the check.
        @return (None): nothing.
        """
        self.sections.append((name, status, lines))

    def failed(self):
        """Whether any recorded check failed.

        @return (bool): True when at least one section is a failure.
        """
        return any(status == "fail" for _, status, _ in self.sections)


def run_git(args, cwd=REPO, check=True):
    """Run a git command and return its stdout.

    @param args (list[str]): git arguments after the executable.
    @param cwd (str): the working directory.
    @param check (bool): raise on a non-zero exit when True.
    @return (subprocess.CompletedProcess): the finished process.
    """
    return subprocess.run(
        ["git", *args], cwd=cwd, check=check, capture_output=True, text=True, encoding="utf-8", errors="replace"
    )


def resolve_base(base):
    """Resolve the base ref and the merge base with HEAD.

    @param base (str): the requested base ref.
    @return (tuple[str, str]): the base commit and the merge base commit.
    """
    probe = run_git(["rev-parse", "--verify", "--quiet", f"{base}^{{commit}}"], check=False)
    if probe.returncode != 0:
        sys.exit(f"precheck: cannot resolve base ref '{base}'. Pass --base <ref> for a ref that exists locally.")
    base_commit = probe.stdout.strip()
    mb = run_git(["merge-base", base_commit, "HEAD"], check=False)
    return base_commit, mb.stdout.strip() if mb.returncode == 0 else base_commit


@functools.lru_cache(maxsize=1)
def untracked_files():
    """List the untracked files git does not ignore.

    @return (frozenset[str]): the repo-relative paths.
    """
    return frozenset(filter(None, run_git(["ls-files", "-z", "--others", "--exclude-standard"]).stdout.split("\0")))


def diff_file(merge_base, path, *options):
    """Diff one file against the merge base, or against nothing when git does not track it yet.

    @param merge_base (str): the merge base commit.
    @param path (str): the repo-relative path.
    @param options (str): extra git diff options.
    @return (str): the diff output.
    """
    target = ["--no-index", os.devnull, path] if path in untracked_files() else [merge_base, "--", path]
    return run_git(["diff", *options, *target], check=False).stdout


def changed_files(merge_base):
    """List files that differ between the merge base and the working tree, untracked files included.

    @param merge_base (str): the merge base commit.
    @return (list[tuple[str, str]]): (status, path) pairs, renames reduced to the new path, "?" for untracked.
    """
    out = run_git(["diff", "--name-status", "-M", merge_base]).stdout
    files = []
    for line in out.splitlines():
        parts = line.split("\t")
        status = parts[0][0]
        path = parts[-1]
        files.append((status, path))
    return files + [("?", path) for path in sorted(untracked_files())]


def added_lines(merge_base, path):
    """Map added line numbers to their text for one file.

    @param merge_base (str): the merge base commit.
    @param path (str): the repo-relative path.
    @return (dict[int, str]): new line number to added line text.
    """
    out = diff_file(merge_base, path, "--unified=0", "--no-color")
    result = {}
    new_line = 0
    for line in out.splitlines():
        if line.startswith("@@"):
            m = re.search(r"\+(\d+)(?:,(\d+))?", line)
            new_line = int(m.group(1)) if m else 0
            continue
        if line.startswith("+++") or line.startswith("---"):
            continue
        if line.startswith("+"):
            result[new_line] = line[1:]
            new_line += 1
        elif not line.startswith("-"):
            new_line += 1
    return result


def read_worktree(path):
    """Read a file from the working tree as text.

    @param path (str): the repo-relative path.
    @return (str | None): the contents, or None when the file is absent.
    """
    full = os.path.join(REPO, path)
    try:
        with open(full, encoding="utf-8") as handle:
            return handle.read()
    except (OSError, UnicodeDecodeError):
        return None


def check_text_rules(files, merge_base):
    """Flag em dashes, BOMs, and non-pragma comments on added lines.

    @param files (list[tuple[str, str]]): changed files.
    @param merge_base (str): the merge base commit.
    @return (list[str]): one message per violation.
    """
    problems = []
    for status, path in files:
        if status == "D":
            continue
        is_py = path.endswith(".py")
        is_ts = path.endswith((".ts", ".tsx"))
        text_kind = path.endswith((".py", ".ts", ".tsx", ".md", ".json", ".yml", ".yaml", ".toml", ".cfg", ".txt"))
        if not text_kind:
            continue
        adds = added_lines(merge_base, path)
        for lineno, text in adds.items():
            if EM_DASH in text:
                problems.append(f"{path}:{lineno}: em dash; replace it with a hyphen, comma, or two sentences")
            if BOM in text:
                problems.append(f"{path}:{lineno}: byte order mark (U+FEFF); save the file as plain UTF-8")
        if is_py:
            problems.extend(_py_comments(path, adds))
        elif is_ts:
            problems.extend(_ts_comments(path, adds))
    return problems


def _py_comments(path, adds):
    """Find disallowed Python comments on added lines.

    @param path (str): the file path.
    @param adds (dict[int, str]): added line numbers to text.
    @return (list[str]): one message per disallowed comment.
    """
    source = read_worktree(path)
    if source is None:
        return []
    out = []
    try:
        tokens = tokenize.tokenize(BytesIO(source.encode("utf-8")).readline)
        for tok in tokens:
            if tok.type != tokenize.COMMENT:
                continue
            lineno = tok.start[0]
            if lineno not in adds:
                continue
            body = tok.string.lstrip("#").strip()
            if lineno == 1 and tok.string.startswith("#!"):
                continue
            if body.startswith("-*-") or body.lower().startswith("coding"):
                continue
            if any(body.startswith(p) for p in PY_PRAGMAS):
                continue
            out.append(f"{path}:{lineno}: comment not allowed; delete it, only '# noqa', '# type:', '# pragma' stay")
    except (tokenize.TokenError, IndentationError, SyntaxError):
        return out
    return out


def _ts_comment_start(line):
    """Return the column of a real comment start on one line, or -1.

    @param line (str): a single source line.
    @return (int): the index of '//' or '/*' outside of a string, else -1.
    """
    quote = None
    i = 0
    n = len(line)
    while i < n:
        ch = line[i]
        if quote:
            if ch == "\\":
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch in "'\"`":
            quote = ch
            i += 1
            continue
        if ch == "/" and i + 1 < n and line[i + 1] in "/*":
            return i
        i += 1
    return -1


def _ts_comments(path, adds):
    """Find disallowed TypeScript comments on added lines.

    @param path (str): the file path.
    @param adds (dict[int, str]): added line numbers to text.
    @return (list[str]): one message per disallowed comment.
    """
    out = []
    for lineno, text in sorted(adds.items()):
        col = _ts_comment_start(text)
        if col < 0:
            continue
        rest = text[col:]
        if rest.startswith("/**"):
            continue
        marker = rest.lstrip("/*").strip()
        if any(marker.startswith(d) or d in rest for d in TS_DIRECTIVES):
            continue
        out.append(f"{path}:{lineno}: comment not allowed; delete it, only doxygen /** */ and tool directives stay")
    return out


def _py_functions(source):
    """Yield top-level and method functions with their line spans and docstring state.

    @param source (str): the file contents.
    @return (list[tuple]): (name, lineno, end, has_doc, skip) per function.
    """
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return []
    parents = {}
    for node in ast.walk(tree):
        for child in ast.iter_child_nodes(node):
            parents[child] = node
    skip_decorators = {
        "property",
        "cached_property",
        "field_validator",
        "model_validator",
        "validator",
        "overload",
        "setter",
        "getter",
        "deleter",
        "staticmethod",
        "root_validator",
    }
    out = []
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        parent = parents.get(node)
        nested = isinstance(parent, (ast.FunctionDef, ast.AsyncFunctionDef))
        dunder = node.name.startswith("__") and node.name.endswith("__")
        decos = set()
        for dec in node.decorator_list:
            name = dec
            if isinstance(dec, ast.Call):
                name = dec.func
            if isinstance(name, ast.Attribute):
                decos.add(name.attr)
            elif isinstance(name, ast.Name):
                decos.add(name.id)
        body = [s for s in node.body if not (isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant))]
        skip = nested or dunder or bool(decos & skip_decorators) or len(body) < 2
        has_doc = ast.get_docstring(node) is not None
        header_start = min([node.lineno, *[d.lineno for d in node.decorator_list]])
        header_end = node.body[0].lineno - 1 if node.body else node.lineno
        out.append((node.name, node.lineno, header_start, header_end, has_doc, skip))
    return out


def check_py_docstrings(path, adds):
    """Flag new or re-signed Python library functions that lack a docstring.

    @param path (str): the file path.
    @param adds (dict[int, str]): added line numbers to text.
    @return (list[str]): one message per function missing a docblock.
    """
    source = read_worktree(path)
    if source is None:
        return []
    out = []
    for name, lineno, header_start, header_end, has_doc, skip in _py_functions(source):
        if skip or has_doc:
            continue
        if any(header_start <= ln <= header_end for ln in adds):
            out.append(f"{path}:{lineno}: function '{name}' needs a one-line doxygen docstring with @param and @return")
    return out


def check_ts_docstrings(path, adds):
    """Flag added or changed exported TypeScript functions that lack a JSDoc block.

    @param path (str): the file path.
    @param adds (dict[int, str]): added line numbers to text.
    @return (list[str]): one message per exported function missing a docblock.
    """
    source = read_worktree(path)
    if source is None:
        return []
    lines = source.splitlines()
    out = []
    for i, line in enumerate(lines):
        if not re.match(r"^export (async )?function [A-Za-z_]", line):
            continue
        decl = line
        j = i
        while "{" not in decl and ";" not in decl and j + 1 < len(lines):
            j += 1
            decl += " " + lines[j]
        if "{" not in decl:
            continue
        body_end = _ts_block_end(lines, j)
        if body_end - j < 2:
            continue
        if not any((i + 1) <= ln <= (j + 1) for ln in adds):
            continue
        prev = lines[i - 1].strip() if i > 0 else ""
        if prev.endswith("*/"):
            continue
        out.append(f"{path}:{i + 1}: exported function needs a one-line doxygen /** */ block with @param and @return")
    return out


def _ts_block_end(lines, start):
    """Find the line index where the brace opened on or after start closes.

    @param lines (list[str]): the file lines.
    @param start (int): the line index holding the opening brace.
    @return (int): the line index of the matching closing brace.
    """
    depth = 0
    seen = False
    for idx in range(start, len(lines)):
        for ch in lines[idx]:
            if ch == "{":
                depth += 1
                seen = True
            elif ch == "}":
                depth -= 1
        if seen and depth <= 0:
            return idx
    return len(lines) - 1


def check_docstrings(files, merge_base):
    """Flag added or changed library functions that lack a docblock.

    @param files (list[tuple[str, str]]): changed files.
    @param merge_base (str): the merge base commit.
    @return (list[str]): one message per function.
    """
    problems = []
    for status, path in files:
        if status == "D":
            continue
        adds = added_lines(merge_base, path)
        if path.startswith(LIB_PY) and path.endswith(".py"):
            problems.extend(check_py_docstrings(path, adds))
        elif path.startswith(LIB_TS) and path.endswith(".ts") and not path.endswith(".test.ts"):
            problems.extend(check_ts_docstrings(path, adds))
    return problems


def check_conformance(files, merge_base):
    """Require both conformance sides to change together when behaviour changes.

    @param files (list[tuple[str, str]]): changed files.
    @param merge_base (str): the merge base commit.
    @return (tuple[str, list[str]]): the status and detail lines.
    """
    paths = {path for _, path in files}
    py_changed = PY_CONF in paths
    ts_changed = TS_CONF in paths
    if py_changed != ts_changed:
        missing = TS_CONF if py_changed else PY_CONF
        return "fail", [f"only one conformance side changed; mirror the case in {missing}"]
    if py_changed and ts_changed:
        return "pass", ["both conformance sides changed"]
    signal_files = []
    for status, path in files:
        if status == "D":
            continue
        if path.endswith(".test.ts") or path.startswith("tests/"):
            continue
        if not (path.startswith(LIB_PY) and path.endswith(".py")) and not (
            path.startswith(LIB_TS) and path.endswith(".ts")
        ):
            continue
        for text in added_lines(merge_base, path).values():
            stripped = text.strip()
            if stripped.startswith(("#", "//", "*", "/*")):
                continue
            if CONFORMANCE_SIGNALS.search(text):
                signal_files.append(path)
                break
    if signal_files:
        shown = ", ".join(sorted(set(signal_files)))
        return "warn", [
            "deterministic behaviour (errors, parsing, validation, or ordering) changed in:",
            f"  {shown}",
            f"add a case to both {PY_CONF} and {TS_CONF}, or state in the PR why it is not deterministic",
        ]
    return "pass", ["no deterministic behaviour change detected"]


def check_size(merge_base):
    """Hold back an outside pull request that changes over MAX_LINES lines, not counting lockfiles and API records.

    @param merge_base (str): the merge base commit.
    @return (tuple[str, list[str]]): the status and detail lines.
    """
    total = 0
    numstat = run_git(["diff", "--numstat", merge_base]).stdout.splitlines()
    numstat += [
        line for path in sorted(untracked_files()) for line in diff_file(merge_base, path, "--numstat").splitlines()
    ]
    for line in numstat:
        added, removed, path = line.split("\t", 2)
        if not UNCOUNTED.search(path) and added != "-":
            total += int(added) + int(removed)
    if total <= MAX_LINES:
        return "pass", [f"{total} changed lines"]
    if os.environ.get("PR_AUTHOR_ASSOCIATION") in ("OWNER", "MEMBER") or "size-ok" in os.environ.get("PR_LABELS", ""):
        return "warn", [f"{total} changed lines, over {MAX_LINES}; allowed for this PR"]
    return "fail", [
        f"{total} changed lines, over {MAX_LINES}; split it into stacked PRs: open the first against main, base each",
        'next one on the previous branch, and give the order in each description ("1/3", "2/3")',
    ]


def _error_names():
    """Read the SelfGraphError classes and the ErrorCode members from the Python errors module.

    @return (tuple[set[str], set[str]]): the class names and the codes.
    """
    try:
        tree = ast.parse(read_worktree(ERRORS_PY) or "")
    except SyntaxError:
        return set(), set()
    classes = {"SelfGraphError"}
    codes = set()
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(getattr(t, "id", None) == "ErrorCode" for t in node.targets):
            elts = getattr(node.value, "slice", None)
            codes = {e.value for e in getattr(elts, "elts", []) if isinstance(e, ast.Constant)}
    grew = True
    while grew:
        grew = False
        for node in tree.body:
            if (
                isinstance(node, ast.ClassDef)
                and node.name not in classes
                and any(getattr(b, "id", None) in classes for b in node.bases)
            ):
                classes.add(node.name)
                grew = True
    return classes, codes


def _py_error_calls(path, adds, classes, codes):
    """Flag added Python SelfGraphError calls that carry no code or a code ErrorCode lacks.

    @param path (str): the file path.
    @param adds (dict[int, str]): added line numbers to text.
    @param classes (set[str]): the SelfGraphError class names.
    @param codes (set[str]): the ErrorCode members.
    @return (list[str]): one message per bad call.
    """
    try:
        tree = ast.parse(read_worktree(path) or "")
    except SyntaxError:
        return []
    aliases = {a.asname: a.name for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) for a in n.names if a.asname}
    out = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        name = func.id if isinstance(func, ast.Name) else getattr(func, "attr", None)
        name = aliases.get(name, name)
        if name not in classes or not any(ln in adds for ln in range(node.lineno, node.end_lineno + 1)):
            continue
        if any(k.arg is None for k in node.keywords):
            continue
        code = next((k.value for k in node.keywords if k.arg == "code"), None)
        if code is None and name == "SelfGraphError":
            out.append(f"{path}:{node.lineno}: {BARE_ERROR}")
        elif isinstance(code, ast.Constant) and code.value not in codes:
            out.append(f"{path}:{node.lineno}: code {code.value!r} is not in ErrorCode; {NEW_CODE}")
    return out


def _blank_ts_literals(source):
    """Blank the TypeScript strings, comments, and regular expressions, keeping offsets and newlines.

    @param source (str): the TypeScript source.
    @return (str): the source with literal and comment text replaced by spaces.
    """
    return TS_BLANKED.sub(lambda m: re.sub(r"[^\n]", " ", m.group()), source)


def _ts_error_calls(path, adds):
    """Flag added TypeScript `new SelfGraphError(...)` calls that pass no code.

    @param path (str): the file path.
    @param adds (dict[int, str]): added line numbers to text.
    @return (list[str]): one message per bad call.
    """
    source = _blank_ts_literals(read_worktree(path) or "")
    out = []
    for m in re.finditer(r"\bnew SelfGraphError\(", source):
        depth = 0
        end = m.end() - 1
        for end in range(m.end() - 1, len(source)):
            depth += {"(": 1, ")": -1}.get(source[end], 0)
            if depth == 0:
                break
        first = source.count("\n", 0, m.start()) + 1
        last = source.count("\n", 0, end) + 1
        if any(ln in adds for ln in range(first, last + 1)) and not re.search(r"\bcode\b", source[m.end() : end]):
            out.append(f"{path}:{first}: {BARE_ERROR}")
    return out


def check_error_codes(files, merge_base):
    """Flag added library errors that raise the base SelfGraphError without a code, or name a code ErrorCode lacks.

    @param files (list[tuple[str, str]]): changed files.
    @param merge_base (str): the merge base commit.
    @return (list[str]): one message per bad call.
    """
    classes, codes = _error_names()
    problems = []
    for status, path in files:
        if status == "D":
            continue
        if path.startswith(LIB_PY) and path.endswith(".py"):
            problems.extend(_py_error_calls(path, added_lines(merge_base, path), classes, codes))
        elif path.startswith(LIB_TS) and path.endswith(".ts"):
            problems.extend(_ts_error_calls(path, added_lines(merge_base, path)))
    return problems


def _py_core_deps(text):
    """Read the package names in pyproject's [project] dependencies.

    @param text (str): the pyproject.toml contents.
    @return (set[str]): the normalized names.
    """
    import tomllib

    deps = tomllib.loads(text).get("project", {}).get("dependencies", [])
    return {re.sub(r"[-_.]+", "-", re.match(r"\s*([A-Za-z0-9._-]+)", d).group(1)).lower() for d in deps}


def _ts_core_deps(text):
    """Read the package names in package.json dependencies and optionalDependencies, which npm installs by default.

    @param text (str): the package.json contents.
    @return (set[str]): the names.
    """
    manifest = json.loads(text)
    return {*manifest.get("dependencies", {}), *manifest.get("optionalDependencies", {})}


def check_core_deps(merge_base):
    """Fail a new core runtime dependency in either SDK, unless the PR has the deps-ok label.

    @param merge_base (str): the merge base commit.
    @return (tuple[str, list[str]]): the status and detail lines.
    """
    messages = []
    skipped = []
    for path, read, where in (
        (PYPROJECT, _py_core_deps, "[project] dependencies; move it to [project.optional-dependencies]"),
        (TS_PACKAGE, _ts_core_deps, "dependencies or optionalDependencies; move it to peerDependencies"),
    ):
        new = read_worktree(path)
        if new is None:
            continue
        old = run_git(["show", f"{merge_base}:{path}"], check=False).stdout
        try:
            added = read(new) - (read(old) if old else set())
        except ImportError:
            skipped.append(f"{path}: not checked, reading it needs tomllib (Python 3.11 or later)")
            continue
        except (ValueError, AttributeError):
            continue
        messages.extend(f"{path}: new core dependency '{name}' in {where}" for name in sorted(added))
    if not messages:
        return ("warn", skipped) if skipped else ("pass", ["no new core dependency"])
    if "deps-ok" in os.environ.get("PR_LABELS", "").split(","):
        return "warn", ["allowed for this PR (deps-ok)"] + messages + skipped
    return "fail", messages + skipped + [
        "the core stays small (AGENTS.md); a maintainer can allow it with the deps-ok label"
    ]


def check_merge(base_commit):
    """Check that HEAD still merges into the base without conflicts.

    @param base_commit (str): the base commit.
    @return (tuple[str, list[str]]): the status and detail lines.
    """
    result = run_git(["merge-tree", "--write-tree", base_commit, "HEAD"], check=False)
    if result.returncode == 0:
        return "pass", ["HEAD merges cleanly into the base"]
    conflicts = [ln for ln in result.stdout.splitlines() if ln and not re.match(r"^[0-9a-f]{40}$", ln)]
    detail = ["rebase on main; HEAD does not merge cleanly:"]
    detail.extend(f"  {ln}" for ln in conflicts[:20])
    return "fail", detail


def _changed_py_tests(files, merge_base):
    """Collect pytest node ids for added or changed test functions.

    @param files (list[tuple[str, str]]): changed files.
    @param merge_base (str): the merge base commit.
    @return (list[tuple[str, str, str]]): (file, node_id, function) per test.
    """
    nodes = []
    for status, path in files:
        if status == "D" or not path.startswith(PY_TEST_GLOB) or not path.endswith(".py"):
            continue
        if os.path.basename(path) in ("helpers.py", "conftest.py"):
            continue
        source = read_worktree(path)
        if source is None:
            continue
        try:
            tree = ast.parse(source)
        except SyntaxError:
            continue
        adds = set(added_lines(merge_base, path))
        for node in tree.body:
            classes = [(None, node)] if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) else []
            if isinstance(node, ast.ClassDef) and node.name.startswith("Test"):
                classes = [(node.name, m) for m in node.body if isinstance(m, (ast.FunctionDef, ast.AsyncFunctionDef))]
            for cls, fn in classes:
                if not fn.name.startswith("test"):
                    continue
                end = getattr(fn, "end_lineno", fn.lineno)
                if not any(fn.lineno <= ln <= end for ln in adds):
                    continue
                node_id = f"{path}::{cls}::{fn.name}" if cls else f"{path}::{fn.name}"
                nodes.append((path, node_id, fn.name))
    return nodes


TS_MARKER = re.compile(r"""\b(it|test|describe)(?:\.\w+)?(?:\([^)]*\))?\s*\(\s*(['"`])(.+?)\2""")
TS_EACH = re.compile(r"^[ \t]*(it|test|describe)\.each\s*(?:<.*?(?<!=)>)?\s*\(", re.M | re.S)
TS_TITLE = re.compile(r"""\s*\(\s*(['"`])(.+?)\1""")


def _after_parens(code, start):
    """Find where the parenthesized group at an offset ends.

    @param code (str): the TypeScript source with its literals blanked.
    @param start (int): the offset of the opening parenthesis.
    @return (int): the offset after its closing parenthesis, or the end of the source when it never closes.
    """
    depth = 0
    for end in range(start, len(code)):
        depth += {"(": 1, ")": -1}.get(code[end], 0)
        if depth == 0:
            return end + 1
    return len(code)


def _ts_markers(lines):
    """Find vitest it, test, and describe calls with their titles and line numbers.

    @param lines (list[str]): the file lines.
    @return (list[tuple[int, str, str]]): (line number, kind, title) per marker.
    """
    source = "\n".join(lines)
    code = _blank_ts_literals(source)
    markers = {}
    for i, (line, blanked) in enumerate(zip(lines, code.split("\n"), strict=False), start=1):
        m = TS_MARKER.search(line)
        if m and blanked[m.start()] != " ":
            markers[i] = (m.group(1), m.group(3))
    for m in TS_EACH.finditer(code):
        title = TS_TITLE.match(source, _after_parens(code, m.end() - 1))
        if title:
            markers[source.count("\n", 0, m.start()) + 1] = (m.group(1), title.group(2))
    return [(i, *markers[i]) for i in sorted(markers)]


def _changed_ts_tests(files, merge_base):
    """Collect vitest titles whose body or header a change touches.

    @param files (list[tuple[str, str]]): changed files.
    @param merge_base (str): the merge base commit.
    @return (dict[str, list[str]]): test file path to the changed titles in it.
    """
    out = {}
    for status, path in files:
        if status == "D" or not path.endswith(TS_TEST_SUFFIX):
            continue
        if path.endswith("conformance.test.ts"):
            continue
        source = read_worktree(path)
        if source is None:
            continue
        lines = source.splitlines()
        adds = {n for n in added_lines(merge_base, path) if lines[n - 1].strip()}
        markers = _ts_markers(lines)
        titles = []
        for idx, (lineno, kind, title) in enumerate(markers):
            if kind == "describe" or "${" in title:
                continue
            end = markers[idx + 1][0] - 1 if idx + 1 < len(markers) else len(lines)
            if any(lineno <= ln <= end for ln in adds):
                titles.append(title)
        if titles:
            out[path] = sorted(set(titles))
    return out


def _materialize_base(base_commit):
    """Extract the base tree into a temporary directory.

    @param base_commit (str): the base commit.
    @return (str): the path to the extracted tree.
    """
    dest = tempfile.mkdtemp(prefix="precheck-base-")
    git = subprocess.Popen(["git", "archive", "--format=tar", base_commit], cwd=REPO, stdout=subprocess.PIPE)
    tar = subprocess.Popen(["tar", "-x", "-C", dest], stdin=git.stdout)
    git.stdout.close()
    tar.communicate()
    git.wait()
    return dest


def _needs_extra(problem):
    """Whether a test failed because an optional package of pyproject.toml is not installed here.

    @param problem (xml.etree.ElementTree.Element): the failure or error element of the junit report.
    @return (bool): True when the missing module is one pyproject.toml names, or selfgraph asked for an extra.
    """
    message = problem.get("message", "")
    if message == "collection failure":
        message = problem.text or ""
    if re.match(r"(selfgraph\.errors\.)?SetupError: ", message):
        return True
    module = re.search(r"^(?:E +)?ModuleNotFoundError: No module named '(?!selfgraph')(\w+)'", message, re.M)
    name = module and re.escape(module[1].replace("_", "-"))
    return bool(name and re.search(rf'"{name}[=<>!~;\["]', read_worktree(PYPROJECT) or ""))


def _junit_cases(xml_path):
    """Read a junit xml file into the name and outcome of each testcase.

    @param xml_path (str): the junit report path.
    @return (list[tuple[str, str]] | None): (name, outcome) per testcase, None with no report.
    """
    try:
        tree = ET.parse(xml_path)
    except (ET.ParseError, FileNotFoundError):
        return None
    cases = []
    for case in tree.iter("testcase"):
        problems = [*case.iter("failure"), *case.iter("error")]
        if case.find("skipped") is not None:
            state = "skipped"
        elif problems:
            state = "missing" if all(map(_needs_extra, problems)) else "failed"
        else:
            state = "passed"
        cases.append((case.get("name", ""), state))
    return cases


def _run_pytest(cwd, node_ids, python, env, xml):
    """Run pytest node ids in one tree.

    @param cwd (str): the tree to run in.
    @param node_ids (list[str]): the node ids.
    @param python (str): the interpreter.
    @param env (dict): the subprocess environment.
    @param xml (str): where pytest writes its junit report.
    @return (list[tuple[str, str]] | str): the testcases, or the reason pytest made no report.
    """
    if not shutil.which(python):
        return f"pytest did not run: no interpreter at {python}"
    done = subprocess.run(
        [
            python,
            "-m",
            "pytest",
            *node_ids,
            "-p",
            "no:cacheprovider",
            "-q",
            "--no-header",
            "-o",
            "addopts=",
            "--junitxml",
            xml,
        ],
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
    )
    cases = _junit_cases(xml)
    return cases if cases is not None else _no_report("pytest", python, done)


def _title_pattern(title):
    """Turn a vitest title as written into a regex for the title as run.

    @param title (str): the source text of the title, such as "rejects %j".
    @return (str): the pattern, where each it.each placeholder matches any text.
    """
    parts = re.split(r"%[sdifjoOc#$]|\$[\w.]+", title)
    return ".*".join(re.escape(re.sub(r"\\(.)", r"\1", part)) for part in parts)


def _run_vitest(cwd, path, titles, env, xml):
    """Run vitest titles of one test file in one tree.

    @param cwd (str): the typescript folder of the tree.
    @param path (str): the repo-relative test file.
    @param titles (list[str]): the test titles.
    @param env (dict): the subprocess environment.
    @param xml (str): where vitest writes its junit report.
    @return (list[tuple[str, str]] | str): the testcases, or the reason vitest made no report.
    """
    name_filter = "(" + "|".join(map(_title_pattern, titles)) + ")"
    rel = os.path.relpath(path, "typescript")
    if os.path.exists(xml):
        os.remove(xml)
    args = ["npx", "vitest", "run", rel, "-t", name_filter, "--reporter=junit", "--outputFile", xml, "--no-color"]
    done = subprocess.run(args, cwd=cwd, env=env, capture_output=True, text=True)
    cases = _junit_cases(xml)
    return cases if cases is not None else _no_report("vitest", "npx", done)


def _no_report(tool, command, done):
    """Describe a test run that wrote no junit report.

    @param tool (str): pytest or vitest.
    @param command (str): the command that ran it.
    @param done (subprocess.CompletedProcess): the finished run.
    @return (str): the reason with the last line of its output.
    """
    last = (done.stderr.strip() or done.stdout.strip()).splitlines()[-1:] or ["no output"]
    return f"{tool} did not run with {command} (exit {done.returncode}): {last[0]}"


def _judge(path, name, base, head, match):
    """Classify one changed test from its outcomes on main and on the branch.

    @param path (str): the test file path.
    @param name (str): the test function or title.
    @param base (list[tuple[str, str]]): the testcases run on main.
    @param head (list[tuple[str, str]]): the testcases run on the branch.
    @param match (Callable[[str, str], bool]): whether a testcase name belongs to the test.
    @return (tuple[str, str]): "ok", "fail", or "note", with the message.
    """
    where = f"{path}:{_line_of(path, name)}: test '{name}'"
    states = {state for case, state in head if match(case, name)}
    if not states:
        return "fail", f"{where} did not run on this branch; fix its import or collection error"
    if "failed" in states:
        return "fail", f"{where} fails on this branch; make it pass before checking that it guards the fix"
    if "passed" not in states and "missing" in states:
        return "note", f"{where} needs a package that is not installed here, so it was not checked"
    if "passed" not in states:
        return "note", f"{where} skips here, so it was not checked on main"
    if any(state == "passed" and match(case, name) for case, state in base):
        return "fail", f"{where} passes on main, so it does not guard the fix; assert the new behaviour or stored state"
    return "ok", ""


def _py_match(case, name):
    """Whether a pytest testcase name is the function or one of its parameters.

    @param case (str): the testcase name.
    @param name (str): the test function name.
    @return (bool): True on a match.
    """
    return case == name or case.startswith(name + "[")


def _ts_match(case, name):
    """Whether a vitest testcase name is the title, after its suites, with the values it.each filled in.

    @param case (str): the testcase name.
    @param name (str): the test title.
    @return (bool): True on a match.
    """
    return re.fullmatch(rf"(?:.* > )?{_title_pattern(name)}", case, re.S) is not None


def _run_py_tests(base_tree, nodes, python, env):
    """Run changed pytest node ids on the base source and on the branch, and judge each.

    @param base_tree (str): the extracted base tree.
    @param nodes (list[tuple[str, str, str]]): (file, node_id, function) per test.
    @param python (str): the interpreter.
    @param env (dict): the subprocess environment.
    @return (list[tuple[str, str]]): the verdict per test, or one failure per file pytest did not run.
    """
    for path, _, _ in nodes:
        dst = os.path.join(base_tree, path)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copyfile(os.path.join(REPO, path), dst)
    head_env = {**env, "KUZU_PATH": os.path.join(base_tree, "precheck-head.kuzu")}
    out = []
    for i, path in enumerate(dict.fromkeys(p for p, _, _ in nodes)):
        node_ids = [n for p, n, _ in nodes if p == path]
        base = _run_pytest(base_tree, node_ids, python, env, os.path.join(base_tree, f"precheck-py-{i}.xml"))
        head = _run_pytest(REPO, node_ids, python, head_env, os.path.join(base_tree, f"precheck-py-head-{i}.xml"))
        failed = [run for run in (base, head) if isinstance(run, str)]
        out.extend(("fail", run) for run in failed)
        if not failed:
            for state in ("skipped", "missing"):
                if (path.removesuffix(".py").replace("/", "."), state) in head:
                    head = [(fn, state) for _, _, fn in nodes]
            out.extend(_judge(p, fn, base, head, _py_match) for p, _, fn in nodes if p == path)
    return out


def _run_ts_tests(base_tree, ts_tests, env):
    """Run changed vitest titles on the base source and on the branch, and judge each.

    @param base_tree (str): the extracted base tree.
    @param ts_tests (dict[str, list[str]]): test file to its changed titles.
    @param env (dict): the subprocess environment.
    @return (list[tuple[str, str]]): the verdict per test, or one failure per file vitest did not run.
    """
    src_nm = os.path.join(REPO, "typescript", "node_modules")
    if not shutil.which("npx") or not os.path.isdir(src_nm):
        return [("fail", "vitest did not run: npx or typescript/node_modules is missing; run npm ci in typescript/")]
    link = os.path.join(base_tree, "typescript", "node_modules")
    if not os.path.exists(link):
        os.symlink(src_nm, link)
    out = []
    for path, titles in ts_tests.items():
        dst = os.path.join(base_tree, path)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copyfile(os.path.join(REPO, path), dst)
        base = _run_vitest(
            os.path.join(base_tree, "typescript"), path, titles, env, os.path.join(base_tree, "precheck-ts.xml")
        )
        head_xml = os.path.join(base_tree, "precheck-ts-head.xml")
        head = _run_vitest(os.path.join(REPO, "typescript"), path, titles, env, head_xml)
        failed = [run for run in (base, head) if isinstance(run, str)]
        out.extend(("fail", run) for run in failed)
        if not failed:
            out.extend(_judge(path, title, base, head, _ts_match) for title in titles)
    return out


def _line_of(path, needle):
    """Return the first line number in a file that mentions a name.

    @param path (str): the repo-relative path.
    @param needle (str): the function or title to find.
    @return (int): the 1-based line number, or 1 when not found.
    """
    source = read_worktree(path) or ""
    for i, line in enumerate(source.splitlines(), start=1):
        if needle in line:
            return i
    return 1


def check_tests_on_main(files, base_commit, merge_base, python):
    """Flag changed tests that do not pass on the branch or already pass on main, unless the PR has tests-ok.

    @param files (list[tuple[str, str]]): changed files.
    @param base_commit (str): the base commit.
    @param merge_base (str): the merge base commit.
    @param python (str): the interpreter for pytest.
    @return (tuple[str, list[str]]): the status and detail lines.
    """
    nodes = _changed_py_tests(files, merge_base)
    ts_tests = _changed_ts_tests(files, merge_base)
    if not nodes and not ts_tests:
        return "pass", ["no added or changed test cases to run"]
    base_tree = _materialize_base(base_commit)
    env = dict(os.environ)
    env["SELFGRAPH_TEST_STORE"] = "kuzu"
    env["SELFGRAPH_TEST_STORES"] = "kuzu"
    env["KUZU_PATH"] = os.path.join(base_tree, "precheck.kuzu")
    env.pop("SELFGRAPH_PY", None)
    verdicts = []
    try:
        if nodes:
            verdicts.extend(_run_py_tests(base_tree, nodes, python, env))
        if ts_tests:
            verdicts.extend(_run_ts_tests(base_tree, ts_tests, env))
    finally:
        shutil.rmtree(base_tree, ignore_errors=True)
    messages = [text for kind, text in verdicts if kind == "fail"]
    notes = [text for kind, text in verdicts if kind == "note"]
    if messages:
        if "tests-ok" in os.environ.get("PR_LABELS", "").split(","):
            return "warn", ["allowed for this PR (tests-ok)"] + messages + notes
        return "fail", messages + notes
    guarded = sum(kind == "ok" for kind, _ in verdicts)
    return "pass", [f"all {guarded} checked tests pass on this branch and fail or error on main"] + notes


def main(argv=None):
    """Run every precheck and print a report.

    @param argv (list[str] | None): command line arguments.
    @return (int): 0 when all checks pass, 1 otherwise.
    """
    parser = argparse.ArgumentParser(description="Review precheck for hydra-db/selfgraph.")
    parser.add_argument("--base", default="origin/main", help="base ref to compare against (default origin/main)")
    parser.add_argument("--python", default=sys.executable, help="interpreter used to run tests on main")
    parser.add_argument(
        "--skip",
        default="",
        help="comma separated checks to skip, e.g. tests,text,docstrings,errors,deps,conformance,size,merge",
    )
    args = parser.parse_args(argv)
    skip = {s.strip() for s in args.skip.split(",") if s.strip()}

    base_commit, merge_base = resolve_base(args.base)
    files = [f for f in changed_files(merge_base) if f[1] not in (".gitignore",)]

    report = Report()

    if "text" not in skip:
        problems = check_text_rules(files, merge_base)
        report.add(
            "comments, em dashes, and BOMs",
            "fail" if problems else "pass",
            problems or ["no banned comments, em dashes, or BOMs on added lines"],
        )

    if "docstrings" not in skip:
        problems = check_docstrings(files, merge_base)
        report.add(
            "docstrings on new library functions",
            "fail" if problems else "pass",
            problems or ["every added or changed library function has a docblock"],
        )

    if "errors" not in skip:
        problems = check_error_codes(files, merge_base)
        report.add(
            "error codes",
            "fail" if problems else "pass",
            problems or ["every added SelfGraphError carries a code listed in ErrorCode"],
        )

    if "deps" not in skip:
        status, lines = check_core_deps(merge_base)
        report.add("core dependencies", status, lines)

    if "conformance" not in skip:
        status, lines = check_conformance(files, merge_base)
        report.add("conformance pair", status, lines)

    if "size" not in skip:
        status, lines = check_size(merge_base)
        report.add("size", status, lines)

    if "merge" not in skip:
        status, lines = check_merge(base_commit)
        report.add("merges into main", status, lines)

    if "tests" not in skip:
        python = os.path.abspath(args.python) if os.sep in args.python else args.python
        status, lines = check_tests_on_main(files, base_commit, merge_base, python)
        report.add("tests fail on main", status, lines)

    report.add("changed files", "info", [f"{status} {path}" for status, path in files])

    print(f"precheck: base {base_commit[:12]}, merge-base {merge_base[:12]}, {len(files)} changed files\n")
    mark = {"pass": "ok  ", "warn": "warn", "fail": "FAIL", "info": "info"}
    for name, status, lines in report.sections:
        print(f"[{mark[status]}] {name}")
        for line in lines:
            print(f"       {line}")
        print()
    if report.failed():
        print("precheck: FAIL. Fix the items above, then run it again.")
        return 1
    print("precheck: all checks passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
