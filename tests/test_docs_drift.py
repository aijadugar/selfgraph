import re
from pathlib import Path

from helpers import heading_slug

from selfgraph.mcp import server as srv
from selfgraph.runtime import GraphSettings, _pinned_namespace

ROOT = Path(__file__).resolve().parents[1]
DOC_GLOBS = ("*.md", "docs/**/*.md", "examples/*.md", "skill/**/*.md", "typescript/*.md")
COUNT_CLAIM = re.compile(r"\b\d+ (?:\[?MCP\]?(?:\([^)]*\))? )?tools\b|\btool count\b|\b\d+ of the \d+\b", re.IGNORECASE)
FENCE = re.compile(r"^( *)```.*?^\1```", re.M | re.S)
DOC_LINK = re.compile(r"\]\(([^)\s#]*)(?:#([^)\s]+))?\)")
REPO = "https://github.com/hydra-db/selfgraph/blob/main/"
EMBEDDED_DEFAULT = re.compile(
    r"\bdefault:? (?:embedded )?`?(?:sqlite|kuzu)`? (?:store|at)\b|\b(?:sqlite|kuzu)`?,? \(?the default\b",
    re.IGNORECASE,
)
STATED_COUNTS = re.compile(
    r"Both servers register the same (\d+) tools with `--tools all`\. Read-only mode serves (\d+) of them\."
)


def doc_pages():
    """Read every Markdown page the docs drift checks cover. @return (dict[Path, str]): text by path from the root."""
    return {path.relative_to(ROOT): path.read_text(encoding="utf-8") for g in DOC_GLOBS for path in ROOT.glob(g)}


def read(path):
    """Read a repository file as text. @param path (str): path from the root. @return (str): the text."""
    return (ROOT / path).read_text(encoding="utf-8")


def tools_section(doc):
    """Cut the "Tools" section out of the MCP docs.

    @param doc (str): the text of docs/mcp.md.
    @return (str): the section text, up to the next heading.
    """
    return doc.split("\n## Tools\n", 1)[1].split("\n#", 1)[0]


def tools_table(doc):
    """List the tool names in the first column of the MCP docs tool table.

    @param doc (str): the text of docs/mcp.md.
    @return (list[str]): every backticked name in the first column, in table order.
    """
    rows = [line.split("|")[1] for line in tools_section(doc).splitlines() if line.startswith("| `")]
    return [name for cell in rows for name in re.findall(r"`([^`]+)`", cell)]


def test_mcp_docs_state_the_registered_tools():
    doc = read("docs/mcp.md")
    stated = STATED_COUNTS.search(tools_section(doc))
    assert stated is not None
    read_only_count = len(srv._served_tools(True, "all", _pinned_namespace(GraphSettings(read_only=True))))
    assert (int(stated.group(1)), int(stated.group(2))) == (len(srv.TOOLS), read_only_count)
    assert sorted(tools_table(doc)) == sorted(fn.__name__ for fn in srv.TOOLS)


def test_docs_state_tool_counts_only_in_the_mcp_tools_section():
    texts = {path.as_posix(): text for path, text in doc_pages().items()}
    section = tools_section(texts["docs/mcp.md"])
    texts["docs/mcp.md"] = texts["docs/mcp.md"].replace(section, STATED_COUNTS.sub("", section, count=1))
    claims = [f"{name}: {match.group(0)}" for name in sorted(texts) for match in COUNT_CLAIM.finditer(texts[name])]
    assert claims == []


def test_docs_do_not_call_an_embedded_store_the_default():
    texts = {path.as_posix(): text for path, text in doc_pages().items()}
    claims = [f"{name}: {match.group(0)}" for name in sorted(texts) for match in EMBEDDED_DEFAULT.finditer(texts[name])]
    assert claims == []


def test_mcp_docs_name_every_registered_tool():
    doc = read("docs/mcp.md")
    assert [fn.__name__ for fn in srv.TOOLS if f"`{fn.__name__}`" not in doc] == []


def test_examples_readme_lists_every_example():
    readme = read("examples/README.md")
    files = [*(ROOT / "examples").glob("*.py"), *(ROOT / "typescript" / "examples").glob("*.*s")]
    assert any(f.suffix == ".ts" for f in files)
    assert sorted(f.name for f in files if f"`{f.name}`" not in readme) == []


def test_examples_tutorial_and_skill_use_a_store_that_needs_no_extra():
    files = [
        ROOT / "docs/tutorial/index.md",
        ROOT / "skill/SKILL.md",
        *(ROOT / "examples").glob("*.py"),
        *(ROOT / "skill/examples").glob("*.py"),
    ]
    uses = [
        f.relative_to(ROOT).as_posix() for f in files if re.search(r"KuzuStore|\[kuzu\]", f.read_text(encoding="utf-8"))
    ]
    assert uses == []


def anchors(text):
    """List the anchors GitHub derives from the headings of a Markdown page.

    @param text (str): the page text.
    @return (set[str]): each heading's slug, suffixed `-1`, `-2`, ... when repeated.
    """
    counts, found = {}, set()
    for heading in re.findall(r"^#+ (.+?)\s*$", FENCE.sub("", text), re.M):
        slug = heading_slug(heading)
        n = counts[slug] = counts.get(slug, -1) + 1
        found.add(f"{slug}-{n}" if n else slug)
    return found


def broken_links(pages):
    """List relative links whose page is missing or whose anchor names no heading of it.

    @param pages (dict[Path, str]): page text by path from the root.
    @return (list[str]): `page: target#anchor` for each broken link.
    """
    broken = []
    for name, text in sorted(pages.items()):
        for target, anchor in DOC_LINK.findall(FENCE.sub("", text)):
            if ":" in target and not target.startswith(REPO):
                continue
            path = ROOT / target.removeprefix(REPO) if target.startswith(REPO) else ROOT / name.parent / target
            page = path if target else ROOT / name
            found = page.is_file() and anchor in anchors(page.read_text(encoding="utf-8")) if anchor else page.exists()
            if not found:
                broken.append(f"{name.as_posix()}: {target}#{anchor}" if anchor else f"{name.as_posix()}: {target}")
    return broken


def test_doc_links_name_a_heading_of_their_page():
    assert broken_links(doc_pages()) == []


def test_package_readmes_link_only_by_full_url():
    relative = [
        f"{name}: {target}"
        for name in ("README.md", "typescript/README.md")
        for target, _ in DOC_LINK.findall(FENCE.sub("", read(name)))
        if target and ":" not in target
    ]
    assert relative == []


def test_doc_link_check_flags_missing_pages_and_headings():
    page = "[a](setup.md) [b](../index.md) [c](../gone.md) [d](../index.md#nope) [e](../../examples)"
    assert broken_links({Path("docs/tutorial/page.md"): page}) == [
        "docs/tutorial/page.md: setup.md",
        "docs/tutorial/page.md: ../gone.md",
        "docs/tutorial/page.md: ../index.md#nope",
    ]


def test_docs_drift_reads_nested_docs_folders():
    pages = {path.as_posix() for path in doc_pages()}
    assert {"docs/tutorial/index.md", "docs/reference/index.md", "docs/maintainers/retrieval.md"} <= pages


def test_every_exported_name_is_on_a_docs_page():
    import selfgraph

    pages = doc_pages()
    shown = {name for path, text in pages.items() if path.parts[0] == "docs" for name in re.findall(r"\w+", text)}
    shown |= {name for page in ("README.md", "typescript/README.md") for name in re.findall(r"\w+", read(page))}
    assert sorted(set(selfgraph.__all__) - shown) == []


def test_the_exports_page_marks_the_names_python_does_not_export():
    import selfgraph

    rows = re.findall(r"^\| (`.+?`)(?: \((Python|TypeScript)\))? \|", read("docs/reference/exports.md"), re.M)
    names = [(name, mark) for cell, mark in rows for name in re.findall(r"`(\w+)`", cell)]
    assert len(names) > 100
    assert [n for n, mark in names if (n in selfgraph.__all__) == (mark == "TypeScript")] == []
