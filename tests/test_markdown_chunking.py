import re

import pytest
from helpers import cli, extracting_llm, fresh_graph, mcp_session, run

from selfgraph import SelfGraphError, ValidationError
from selfgraph.extraction import chunk_markdown, chunk_text

DOC = (
    "Intro about Acme.\n\n# Guide #\nAnn works at Acme.\n\n```sh\n# not a heading\n```\n## Install\r\n"
    "Ann installs the Widget.\n### \n#### Deep\nrocket text\n# Empty\n\n# Other\nlast"
)


def stored_chunks(g, sv):
    """Read a source version's stored chunk nodes in order.

    @param g (SelfGraph): the graph.
    @param sv (str): the source version id.
    @return (list[dict]): the chunk nodes.
    """
    return run(g.store.child_nodes(g.namespace, "SourceVersion", sv, "HAS_CHUNK", "Chunk", order_by="index"))


def test_chunk_markdown_splits_on_headings_outside_fences_and_keeps_each_section():
    chunks = chunk_markdown(DOC)
    assert [(c.index, c.section) for c in chunks] == [
        (0, ""),
        (1, "Guide"),
        (2, "Guide > Install"),
        (3, "Guide > Install > Deep"),
        (4, "Other"),
    ]
    assert all(DOC[c.start_offset : c.end_offset] == c.text for c in chunks)
    assert chunks[1].text.endswith("```sh\n# not a heading\n```\n")
    small = chunk_markdown(DOC, max_tokens=4, overlap_tokens=1)
    assert len(small) > len(chunks)
    for section in {c.section for c in chunks}:
        start = min(c.start_offset for c in chunks if c.section == section)
        end = max(c.end_offset for c in chunks if c.section == section)
        assert all(start <= c.start_offset and c.end_offset <= end for c in small if c.section == section)
    assert chunk_text(DOC)[0].section is None
    assert chunk_markdown("  \n") == []
    with pytest.raises(ValidationError, match="max_tokens must be at least 1"):
        chunk_markdown("", max_tokens=0)


def test_markdown_backtick_fence_line_with_a_later_backtick_is_text():
    cases = [
        ("```npm install``` installs it.", ["Setup", "Pricing"]),
        ("  ````a``b````", ["Setup", "Pricing"]),
        ("``` a`", ["Setup", "Pricing"]),
        ("```sh title", ["Setup"]),
        ("~~~ a`b", ["Setup"]),
    ]
    text = "# Setup\nRun this:\n{}\n\n# Pricing\nThe plan costs $5.\n"
    assert [(line, [c.section for c in chunk_markdown(text.format(line))]) for line, _ in cases] == cases


def test_markdown_section_drops_the_inline_markup_of_its_headings():
    text = "# **Setup** [guide](https://x.y/a) `cli`\n## _Run_ `__init__` on snake_case\nAnn runs Postgres.\n"
    assert [c.section for c in chunk_markdown(text)] == ["Setup guide cli > Run __init__ on snake_case"]
    wrapped = (
        "# [`run_it`](https://x.y/a) and **the `*cli*` tool** at [docs](https://x.y/`b`) \x000\x00\nAnn runs it.\n"
    )
    assert [c.section for c in chunk_markdown(wrapped)] == ["run_it and the *cli* tool at docs \x000\x00"]


def test_markdown_chunking_stores_sections_and_shows_them_above_passages():
    g = fresh_graph("md")
    plain = run(g.insert.text(DOC, source_id="plain"))
    assert "section" not in stored_chunks(g, plain.source_version)[0]
    result = run(g.insert.text(DOC, source_id="guide", chunking="markdown"))
    stored = stored_chunks(g, result.source_version)
    assert [c["section"] for c in stored] == ["", "Guide", "Guide > Install", "Guide > Install > Deep", "Other"]
    assert stored[2]["id"] == f"{result.source_version}:chunk:2"
    lines = run(g.retrieve("Ann widget install")).context.splitlines()
    at = lines.index("SOURCE | [section: Guide > Install]")
    assert lines[at + 1 : at + 3] == ["SOURCE | ## Install", "SOURCE | Ann installs the Widget."]


def test_numbered_retrieve_numbers_the_section_line_with_its_passage():
    g = fresh_graph("md-num")
    sv = run(g.insert.text(DOC, source_id="guide", chunking="markdown")).source_version
    plain = run(g.retrieve("Ann widget install"))
    result = run(g.retrieve("Ann widget install", numbered=True))
    install = next(r for r in result.evidence if r.id == f"{sv}:chunk:2")
    assert install.kind == "passage"
    assert install.text == "[section: Guide > Install]\n## Install\nAnn installs the Widget."
    lines = result.context.split("\n")
    at = lines.index(f"SOURCE #{install.n} | [section: Guide > Install]")
    assert lines[at + 1 : at + 3] == [
        f"SOURCE #{install.n} | ## Install",
        f"SOURCE #{install.n} | Ann installs the Widget.",
    ]
    assert plain.context == "\n".join(re.sub(r" #[0-9]+ \| ", " | ", line, count=1) for line in lines)
    assert len({line.split(" | ", 1)[0] for line in lines}) == len(result.evidence)
    assert run(g.check_citations(f"Ann installs the Widget [{install.n}].", result)).ok


def test_markdown_chunking_reaches_the_llm_sync_cli_and_mcp(capsys):
    llm = extracting_llm([("Person", "Ann"), ("Company", "Acme")], [("Ann", "WORKS_AT", "Acme")])
    g = fresh_graph("md-llm", llm=llm, extraction="llm")
    result = run(g.insert.text(DOC, source_id="guide", chunking="markdown"))
    assert sum(name == "_EntitiesOut" for name, _, _ in llm.calls) == 5
    ids = {c["id"] for c in stored_chunks(g, result.source_version)}
    cited = {e.chunk_id for e in run(g.relations.evidence(result.relations[0].id)).items}
    assert cited and cited <= ids
    synced = run(g.insert.sync({"other": DOC}, chunking="markdown"))
    assert stored_chunks(g, synced.sources[0].source_version)[4]["section"] == "Other"
    for call in (g.insert.text(DOC, chunking="words"), g.insert.sync({}, chunking="words")):
        with pytest.raises(ValidationError, match="^chunking must be one of tokens, markdown, got 'words'$") as raised:
            run(call)
        assert (raised.value.code, raised.value.field) == ("invalid_argument", "chunking")
    out = cli(g, ["insert", "text", DOC, "--source-id", "cli", "--chunking", "markdown"], capsys)
    assert stored_chunks(g, out["source_version"])[1]["section"] == "Guide"
    with pytest.raises(SelfGraphError, match="--chunking got 'words'; choose from tokens, markdown") as raised:
        cli(g, ["sync", ".", "--chunking", "words"], capsys)
    assert raised.value.field == "chunking"
    with mcp_session("md-mcp") as srv:
        sv = run(srv.insert_text(DOC, source_id="mcp", chunking="markdown"))["source_version"]
        graph = run(srv._graph_handle())
        assert stored_chunks(graph, sv)[3]["section"] == "Guide > Install > Deep"


def test_mcp_sync_folder_takes_chunking(tmp_path, monkeypatch):
    (tmp_path / "notes").mkdir()
    (tmp_path / "notes" / "guide.md").write_bytes(DOC.encode("utf-8"))
    monkeypatch.chdir(tmp_path)
    with mcp_session("md-sync") as srv:
        sv = run(srv.sync_folder("notes", chunking="markdown"))["sources"][0]["source_version"]
        sections = [c["section"] for c in stored_chunks(run(srv._graph_handle()), sv)]
        assert sections == ["", "Guide", "Guide > Install", "Guide > Install > Deep", "Other"]


@pytest.mark.parametrize("fallback", [False, True])
@pytest.mark.parametrize(
    "block",
    [
        "Paragraph words. " * 12 + "\n\n",
        "```txt\n" + "sample line\n" * 10 + "```\n\n",
        "- first item with detail\n  continuation\n" * 6 + "\n",
        "| Name | Value |\n| --- | --- |\n" + "| row | value |\n" * 10 + "\n",
    ],
)
def test_markdown_keeps_fitting_blocks_whole(monkeypatch, fallback, block):
    from selfgraph.extraction import chunking

    if fallback:
        monkeypatch.setattr(chunking, "_encoder", lambda: None)
    text = "# Guide\n" + block * 4
    size = chunking.count_tokens(block) * 2
    chunks = chunk_markdown(text, max_tokens=size, overlap_tokens=0)
    boundaries = {len("# Guide\n") + len(block) * i for i in range(1, 5)}
    assert len(chunks) > 1
    assert all(c.end_offset in boundaries for c in chunks)
    assert all(chunking.count_tokens(c.text) <= size for c in chunks)
    assert "".join(c.text for c in chunks).split() == text.split()


@pytest.mark.parametrize("fallback", [False, True])
def test_markdown_balances_tiny_tails_and_bounds_long_sections(monkeypatch, fallback):
    from selfgraph.extraction import chunking

    if fallback:
        monkeypatch.setattr(chunking, "_encoder", lambda: None)
    text = "# Guide\n" + "word " * 130
    chunks = chunk_markdown(text, max_tokens=128, overlap_tokens=0)
    assert len(chunks) == 2
    assert all(40 <= chunking.count_tokens(c.text) <= 128 for c in chunks)
    assert "".join(c.text for c in chunks).split() == text.split()
    long = "# Guide\n" + "- item with detail\n" * 200
    chunks = chunk_markdown(long, max_tokens=64, overlap_tokens=0)
    assert all(c.text.endswith("\n") for c in chunks)
    assert all(chunking.count_tokens(c.text) <= 64 for c in chunks)
    assert "".join(c.text for c in chunks).split() == long.split()
    for unit in ("rocket \U0001f680 ", "漢字。", "x" * 100, "| row | value |\n"):
        text = "# Guide\n" + unit * 20
        for size in (1, 4, 16):
            chunks = chunk_markdown(text, max_tokens=size)
            assert all(text[c.start_offset : c.end_offset] == c.text for c in chunks)
            assert all(chunking.count_tokens(c.text) <= size or len(c.text) == 1 for c in chunks)
            assert all(
                char.isspace() or any(c.start_offset <= i < c.end_offset for c in chunks) for i, char in enumerate(text)
            )


@pytest.mark.parametrize("fallback", [False, True])
def test_markdown_zero_overlap_preserves_every_character(monkeypatch, fallback):
    from selfgraph.extraction import chunking

    if fallback:
        monkeypatch.setattr(chunking, "_encoder", lambda: None)
    doc = "```python\ndef f():\n" + "    print(1)\n" * 25 + "```\n"
    chunks = chunk_markdown(doc, max_tokens=32, overlap_tokens=0)
    assert "".join(c.text for c in chunks) == doc
    assert all(doc[c.start_offset : c.end_offset] == c.text for c in chunks)


def test_markdown_keeps_a_fenced_block_whole_when_its_edge_fits_the_budget(monkeypatch):
    from selfgraph.extraction import chunking

    monkeypatch.setattr(chunking, "_encoder", lambda: None)
    doc = "```txt\n" + "sample line\n" * 15 + "```\n\n" + "word " * 20
    block = "```txt\n" + "sample line\n" * 15 + "```\n"
    chunks = chunk_markdown(doc, max_tokens=64, overlap_tokens=0)
    assert len(chunks) > 1
    assert any(block in c.text for c in chunks)
    assert not any(c.start_offset < doc.index(block) + len(block) < c.end_offset for c in chunks)
    assert "".join(c.text for c in chunks) == doc


ARABIC_LIST = "مقدمة قصيرة هنا\n١. البند الأول في القائمة\nسطر آخر بعد القائمة\n٢. البند الثاني\n"


@pytest.mark.parametrize(
    ("size", "expected"),
    [
        (
            20,
            [
                "مقدمة قصيرة هنا\n",
                "١. البند الأول في ",
                "القائمة\nسطر آخر بعد ",
                "القائمة\n٢. البند الثاني\n",
            ],
        ),
        (
            40,
            [
                "مقدمة قصيرة هنا\n١. البند الأول في ",
                "القائمة\nسطر آخر بعد القائمة\n٢. البند الثاني\n",
            ],
        ),
    ],
)
def test_markdown_list_numbers_are_ascii_digits_as_in_typescript(size, expected):
    pytest.importorskip("tiktoken")
    assert [c.text for c in chunk_markdown(ARABIC_LIST, max_tokens=size, overlap_tokens=0)] == expected


def test_markdown_keeps_a_list_item_whole_when_its_edge_fits_the_budget(monkeypatch):
    from selfgraph.extraction import chunking

    monkeypatch.setattr(chunking, "_encoder", lambda: None)
    doc = "- item\n" + "  detail\n" * 21 + "- two\n" + "  tail line\n" * 9
    item = "- item\n" + "  detail\n" * 21
    chunks = chunk_markdown(doc, max_tokens=64, overlap_tokens=0)
    assert len(chunks) > 1
    assert any(item in c.text for c in chunks)
    assert not any(c.start_offset < len(item) < c.end_offset for c in chunks)
    assert "".join(c.text for c in chunks) == doc


def test_markdown_overlap_starts_never_land_inside_a_fenced_block(monkeypatch):
    from selfgraph.extraction import chunking

    monkeypatch.setattr(chunking, "_encoder", lambda: None)
    doc = ("```txt\n" + "sample line\n" * 10 + "```\n\n") * 4
    chunks = chunk_markdown(doc, max_tokens=64)
    assert len(chunks) > 1
    assert all(c.text.startswith("```txt") for c in chunks)
    assert all(doc[c.start_offset : c.end_offset] == c.text for c in chunks)


def test_markdown_front_matter_does_not_pollute_nested_breadcrumbs():
    text = "---\r\n# metadata\r\ntitle: Guide\r\n---\r\nIntro\r\n# Root\n## Empty\n#### Deep\nbody\n## Peer\nlast"
    chunks = chunk_markdown(text)
    assert [c.section for c in chunks] == ["", "Root > Empty > Deep", "Root > Peer"]
    assert chunks[0].text.startswith("---\r\n# metadata")
    assert chunks[1].text == "#### Deep\nbody\n"
    assert all(text[c.start_offset : c.end_offset] == c.text for c in chunks)


def test_markdown_repeats_table_labels_in_retrieved_continuations():
    header = "| Region | FY2024 | FY2023 |\n|---|---|---|\n"
    table = header + "".join(f"| Unit {i} | 42 | 31 |\n" for i in range(60)) + "| Aurora | 917 | 608 |"
    g = fresh_graph("table-labels")
    sv = run(g.insert.text(table, source_id="sales", chunking="markdown", facts={})).source_version
    chunks = chunk_markdown(table)
    assert len(chunks) > 1
    assert all(c.text.startswith(header + "| ") for c in chunks)
    result = run(g.retrieve("Aurora", numbered=True, budget_tokens=4096))
    passage = next(e for e in result.evidence if "Aurora" in e.text)
    assert passage.id == f"{sv}:chunk:{chunks[-1].index}"
    assert passage.text.startswith(header)


@pytest.mark.parametrize("fallback", [False, True])
def test_markdown_keeps_table_headers_local_and_bounded(monkeypatch, fallback):
    from selfgraph.extraction import chunking

    if fallback:
        monkeypatch.setattr(chunking, "_encoder", lambda: None)
    a = "| West \\| East | Sales |\n|:---|---:|\n"
    b = "Place | Costs\n--- | ---\n"
    small = a + "| Paris | 2 |\n"
    assert [c.text for c in chunk_markdown(small)] == [small]
    text = "# Sales 🚀\n" + a + "| Paris | 2 |\n" * 40 + "\n" + b + "Rome | 3\n" * 40
    chunks = chunk_markdown(text, max_tokens=48, overlap_tokens=0)
    assert all(chunking.count_tokens(c.text) <= 48 for c in chunks)
    for name, header in (("Paris", a), ("Rome", b)):
        pieces = [c for c in chunks if name in c.text]
        assert len(pieces) > 1
        assert all(c.text.startswith(header) and c.section == "Sales 🚀" for c in pieces)
        assert all(c.text == header + text[c.start_offset : c.end_offset] for c in pieces[1:])
    wide = "A | B\r\n---|---\r\n" + "A | 💵\r\n" * 10
    assert all(chunking.count_tokens(c.text) <= 8 for c in chunk_markdown(wide, max_tokens=8))
    fenced = "~~~md\n" + small * 8 + "~~~"
    for doc, size in ((fenced, 48), (small, 2)):
        parts = chunk_markdown(doc, max_tokens=size, overlap_tokens=0)
        assert all(
            c.text == doc[c.start_offset : c.end_offset] and chunking.count_tokens(c.text) <= size for c in parts
        )


def test_markdown_table_scan_stays_linear_on_long_tab_runs(monkeypatch):
    import time

    from selfgraph.extraction import chunking

    monkeypatch.setattr(chunking, "_encoder", lambda: None)
    tabs = "\t" * 50_000
    header = "| a | b |\n|---|---|\n"
    rows = "".join(f"| {i} | {i * 7} |\n" for i in range(60))
    doc = f"#{tabs}Sales\n{header}{rows}| big |{tabs}x |\n#{tabs}|\n"
    began = time.perf_counter()
    chunks = chunk_markdown(doc, max_tokens=64, overlap_tokens=0)
    assert time.perf_counter() - began < 5
    assert next(c for c in chunks if "| 59 | 413 |" in c.text).text.startswith(header)
    assert all(doc[c.start_offset : c.end_offset] in c.text for c in chunks)
