import xml.etree.ElementTree as ET
from datetime import datetime, timezone

import pytest
from helpers import fresh_graph, kuzu_main, run

from selfgraph import Entity, NeighborsResult, PathResult, Relation, neighbors_dot, neighbors_graphml, neighbors_mermaid
from selfgraph._diagram import graph_html, subgraph_graphml
from selfgraph.cli import _mermaid_note, build_parser, dispatch, main
from selfgraph.errors import ValidationError

T = datetime(2025, 1, 1, tzinfo=timezone.utc)
FACTS = {
    "entities": [
        {"type": "Person", "name": "Ada"},
        {"type": "Person", "name": "Bob"},
        {"type": "Machine", "name": "Engine"},
    ],
    "relations": [
        {"id": "relation:built", "from_entity": "person:ada", "type": "BUILT", "to_entity": "machine:engine"},
        {"id": "relation:knows", "from_entity": "person:bob", "type": "KNOWS", "to_entity": "person:ada"},
    ],
}
NEAR_MERMAID = """flowchart LR
    n0["Engine (Machine)"]
    n1["Ada (Person)"]
    n2["Bob (Person)"]
    n1 -->|"BUILT"| n0
    n2 -->|"KNOWS"| n1
    classDef start stroke-width:3px
    class n1 start"""
NEAR_DOT = """digraph {
    "n0" [label="Engine (Machine)"];
    "n1" [label="Ada (Person)", style=bold];
    "n2" [label="Bob (Person)"];
    "n1" -> "n0" [label="BUILT"];
    "n2" -> "n1" [label="KNOWS"];
}"""
PATH_MERMAID = """flowchart LR
    n0["Engine (Machine)"]
    n1["Ada (Person)"]
    n2["Bob (Person)"]
    n1 -->|"BUILT"| n0
    n2 -->|"KNOWS"| n1
    classDef start stroke-width:3px
    class n2 start
    classDef finish stroke-width:3px,stroke-dasharray:5 5
    class n0 finish"""
PATH_DOT = """digraph {
    "n0" [label="Engine (Machine)", peripheries=2];
    "n1" [label="Ada (Person)"];
    "n2" [label="Bob (Person)", style=bold];
    "n1" -> "n0" [label="BUILT"];
    "n2" -> "n1" [label="KNOWS"];
}"""


def entity(eid, name, etype="Thing"):
    return Entity(id=eid, type=etype, name=name, created_at=T, updated_at=T)


def graph():
    g = fresh_graph("diagram")
    run(g.insert.facts(FACTS))
    return g


def printed(g, argv, capsys):
    run(dispatch(g, build_parser().parse_args(argv)))
    return capsys.readouterr().out


def test_neighbors_render_as_mermaid_and_dot_in_id_order_with_the_start_marked():
    near = run(graph().neighbors("person:ada"))
    assert neighbors_mermaid(near) == NEAR_MERMAID
    assert neighbors_dot(near) == NEAR_DOT


def test_a_cut_walk_is_marked_in_both_formats():
    near = run(graph().neighbors("person:ada")).model_copy(update={"truncated": True})
    cut = "truncated: the walk was cut short, so some nodes and relations are missing"
    assert neighbors_mermaid(near).splitlines()[1] == f"    %% {cut}"
    assert neighbors_dot(near).splitlines()[1] == f"    // {cut}"


def test_a_path_renders_its_steps_with_the_start_and_end_marked():
    g = graph()
    path = run(g.find_path("person:bob", "machine:engine"))
    assert neighbors_mermaid(path) == PATH_MERMAID
    assert neighbors_dot(path) == PATH_DOT
    lost = run(g.find_path("machine:engine", "person:bob", direction="out"))
    assert lost.found is False
    assert neighbors_mermaid(lost).splitlines()[:2] == ["flowchart LR", "    %% no path was found"]
    assert neighbors_dot(lost) == "\n".join(
        [
            "digraph {",
            "    // no path was found",
            '    "n0" [label="Engine (Machine)", style=bold];',
            '    "n1" [label="Bob (Person)", peripheries=2];',
            "}",
        ]
    )


def test_labels_escape_quotes_brackets_newlines_and_keep_unicode():
    odd = entity("thing:odd", 'A "q" [b] (c) {d} | #1 <i> & `t` \\ x\ny\rz')
    uni = entity("thing:uni", "Zoë 東京 🚀")
    rel = Relation(
        id="relation:r",
        revision=1,
        from_entity="thing:odd",
        type="SEES",
        to_entity="thing:uni",
        created_at=T,
        is_current=True,
    )
    result = NeighborsResult(start=odd, relations=[rel], neighbors=[{"entity": uni, "distance": 1}])
    assert neighbors_mermaid(result).splitlines()[1:3] == [
        '    n0["A #34;q#34; #91;b#93; #40;c#41; #123;d#125; #124; #35;1 #60;i#62; #38; #96;t#96; \\ x#10;y#13;z (Thing)"]',
        '    n1["Zoë 東京 🚀 (Thing)"]',
    ]
    assert neighbors_dot(result).splitlines()[1:3] == [
        '    "n0" [label="A \\"q\\" [b] (c) {d} | #1 <i> & `t` \\\\ x\\ny\\rz (Thing)", style=bold];',
        '    "n1" [label="Zoë 東京 🚀 (Thing)"];',
    ]
    hidden = NeighborsResult(start=entity("thing:h", "abc\u202edef\u200bg 👩\u200d💻"), relations=[])
    assert neighbors_mermaid(hidden).splitlines()[1] == '    n0["abc#8238;def#8203;g 👩\u200d💻 (Thing)"]'
    assert (
        neighbors_dot(hidden).splitlines()[1]
        == '    "n0" [label="abc\\\\u202edef\\\\u200bg 👩\u200d💻 (Thing)", style=bold];'
    )


def test_empty_neighbors_render_the_start_alone_and_skip_relations_off_the_result():
    start = entity("thing:a", "a")
    stray = Relation(
        id="relation:x",
        revision=1,
        from_entity="thing:a",
        type="LINKS",
        to_entity="thing:z",
        created_at=T,
        is_current=True,
    )
    empty = NeighborsResult(start=start, relations=[stray])
    assert neighbors_mermaid(empty) == "\n".join(
        ["flowchart LR", '    n0["a (Thing)"]', "    classDef start stroke-width:3px", "    class n0 start"]
    )
    assert neighbors_dot(empty) == 'digraph {\n    "n0" [label="a (Thing)", style=bold];\n}'
    assert neighbors_dot(PathResult(start=start, end=start, found=True)) == "\n".join(
        ["digraph {", '    "n0" [label="a (Thing)", style=bold, peripheries=2];', "}"]
    )


@pytest.mark.parametrize("draw", [neighbors_mermaid, neighbors_dot, neighbors_graphml])
def test_diagrams_refuse_a_retrieve_result(draw):
    with pytest.raises(ValidationError, match="^a diagram needs a neighbors or find_path result, got ") as caught:
        draw(run(graph().retrieve("Ada")))
    assert caught.value.field == "result"


def test_graphml_renders_walks_subgraphs_and_escapes_xml():
    start = entity("thing:a", "A & <B> \"C\" 'D' \x01\u202e\ufffe\uffff")
    end = entity("thing:b", "Bob")
    edge = Relation(
        id="relation:1",
        revision=1,
        from_entity="thing:a",
        type="KNOWS & TRUSTS",
        to_entity="thing:b",
        created_at=T,
        is_current=True,
    )
    walk = PathResult(start=start, end=end, found=True, steps=[], truncated=True)
    xml_text = neighbors_graphml(walk)
    root = ET.fromstring(xml_text)
    assert root.tag == "{http://graphml.graphdrawing.org/xmlns}graphml"
    assert "truncated: the walk was cut short" in xml_text
    assert 'key="d_name">A &amp; &lt;B&gt; &quot;C&quot; &apos;D&apos; \\u0001\\u202e\\ufffe\\uffff</data>' in xml_text
    assert 'key="d_role">start</data>' in xml_text
    assert 'key="d_role">finish</data>' in xml_text
    self_xml = neighbors_graphml(PathResult(start=end, end=end, found=True))
    assert 'key="d_role">start,finish</data>' in self_xml
    sub = run(graph().retrieve("Ada")).subgraph
    sub_xml = subgraph_graphml(sub)
    sub_root = ET.fromstring(sub_xml)
    assert sub_root.tag == "{http://graphml.graphdrawing.org/xmlns}graphml"
    assert 'key="d_role"' not in sub_xml
    assert 'key="d_edge_type">BUILT</data>' in sub_xml
    assert neighbors_graphml(NeighborsResult(start=start, relations=[edge])).count("<edge ") == 0


def test_cli_prints_neighbors_and_path_as_json_mermaid_or_dot(capsys, tmp_path):
    g = graph()
    assert printed(g, ["neighbors", "person:ada", "--format", "mermaid"], capsys) == NEAR_MERMAID + "\n"
    assert printed(g, ["neighbors", "person:ada", "--format", "dot"], capsys) == NEAR_DOT + "\n"
    assert "<graphml " in printed(g, ["neighbors", "person:ada", "--format", "graphml"], capsys)
    assert '"neighbors": [' in printed(g, ["neighbors", "person:ada", "--format", "json"], capsys)
    assert '"start": {' in printed(g, ["neighbors", "person:ada"], capsys)
    path = ["path", "person:bob", "machine:engine"]
    assert printed(g, [*path, "--format", "mermaid"], capsys) == PATH_MERMAID + "\n"
    assert printed(g, [*path, "--format", "dot"], capsys) == PATH_DOT + "\n"
    assert "<graphml " in printed(g, [*path, "--format", "graphml"], capsys)
    assert '"found": true' in printed(g, path, capsys)
    for command in (["neighbors", "thing:a"], ["path", "thing:a", "thing:b"]):
        assert kuzu_main(tmp_path, *command, "--format", "svg") == 2
        err = capsys.readouterr().err
        assert err.startswith("error[invalid_argument]: --format got 'svg'; choose from json, mermaid, dot, graphml")
        assert "field: format" in err


def test_cli_exports_bounded_type_and_query_diagrams_and_accepts_empty_graph(capsys):
    g = graph()
    whole_mmd = printed(g, ["export", "mermaid"], capsys)
    assert "Ada (Person)" in whole_mmd and "Bob (Person)" in whole_mmd and "Engine (Machine)" in whole_mmd
    whole_dot = printed(g, ["export", "dot"], capsys)
    assert whole_dot.startswith("digraph {") and "Engine (Machine)" in whole_dot
    whole_graphml = printed(g, ["export", "graphml"], capsys)
    assert ET.fromstring(whole_graphml).tag == "{http://graphml.graphdrawing.org/xmlns}graphml"
    assert '<data key="d_name">Engine</data>' in whole_graphml
    typed = printed(g, ["export", "mermaid", "-", "--type", "Person", "--depth", "1", "--max-nodes", "2"], capsys)
    assert "Ada (Person)" in typed and "Bob (Person)" in typed and "Engine (Machine)" not in typed
    only_seed = printed(g, ["export", "mermaid", "-", "--type", "Person", "--depth", "1", "--max-nodes", "1"], capsys)
    assert "Ada (Person)" in only_seed and "Engine (Machine)" not in only_seed
    queried = printed(g, ["export", "dot", "-", "--query", "Ada", "--depth", "1"], capsys)
    assert queried.startswith("digraph {") and "Ada (Person)" in queried
    over_thousand = printed(g, ["export", "mermaid", "-", "--max-nodes", "1001"], capsys)
    assert "Ada (Person)" in over_thousand
    unmatched = printed(g, ["export", "dot", "-", "--type", "UnknownType"], capsys)
    assert unmatched == "digraph {\n}\n"
    empty = fresh_graph("diagram-empty")
    assert printed(empty, ["export", "mermaid"], capsys) == "flowchart LR\n"
    assert printed(empty, ["export", "dot"], capsys) == "digraph {\n}\n"


def test_a_mermaid_diagram_over_500_edges_adds_a_note(capsys):
    args = build_parser().parse_args(["export", "mermaid"])
    text = "flowchart LR\n" + "\n".join(f'    n0 -->|"R"| n{i}' for i in range(501))
    assert _mermaid_note(args, text, "--max-nodes") == text
    assert capsys.readouterr().err == (
        "note: the diagram has 501 edges and Mermaid draws at most 500 by default; "
        "use --format dot or a lower --max-nodes\n"
    )
    _mermaid_note(args, text.rsplit("\n", 1)[0], "--max-nodes")
    assert capsys.readouterr().err == ""


def test_bad_max_nodes_and_empty_query_name_the_subcommand(capsys):
    cases = [
        (["export", "mermaid", "--max-nodes", "0"], "--max-nodes must be >= 1, got 0", "selfgraph export mermaid"),
        (["view", "--max-nodes", "0"], "--max-nodes must be >= 1, got 0", "selfgraph view"),
        (["export", "dot", "--query", ""], "query cannot be empty", "selfgraph export dot"),
        (["view", "--query", ""], "query cannot be empty", "selfgraph view"),
    ]
    for argv, message, command in cases:
        assert main(["--store", "sqlite", "--uri", ":memory:", *argv]) == 2
        err = capsys.readouterr().err
        assert err.startswith(f"error[invalid_argument]: {message}\n") and f"command: {command}\n" in err


def test_python_diagram_file_error_is_a_validation_error(tmp_path):
    from selfgraph.cli import _diagram_export, _view_graph

    with pytest.raises(ValidationError, match="cannot write the diagram"):
        run(_diagram_export(graph(), build_parser().parse_args(["export", "mermaid", str(tmp_path)])))
    with pytest.raises(ValidationError, match="cannot write the graph view"):
        run(_view_graph(graph(), build_parser().parse_args(["view", "--out", str(tmp_path)])))


def test_html_view_embeds_evidence_and_escapes_script_end_tags(tmp_path):
    g = fresh_graph("diagram-view")
    rich = {
        "entities": [{"type": "Person", "name": "Ada"}, {"type": "Machine", "name": "Engine"}],
        "relations": [
            {
                "id": "relation:built",
                "from_entity": "person:ada",
                "type": "BUILT",
                "to_entity": "machine:engine",
                "event_time": "2024-06-01T00:00:00Z",
                "evidence": [{"source_id": "src:1", "quote": "Ada built </script><p>Engine"}],
            }
        ],
        "preferences": [
            {"subject_entity": "person:ada", "stance": "preference", "key": "tool", "value_entity": "machine:engine"}
        ],
        "decisions": [
            {
                "title": "Ship Engine",
                "actor_entity": "person:ada",
                "outcome_entity": "machine:engine",
                "status": "reversed",
            }
        ],
    }
    run(g.insert.facts(rich))
    out = tmp_path / "view.html"
    run(dispatch(g, build_parser().parse_args(["view", "--out", str(out)])))
    html = out.read_text(encoding="utf-8")
    assert "</script><p>Engine" not in html and "Ada built \\u003c/script>\\u003cp>Engine" in html
    assert (
        "src:1" in html
        and "typeColor" in html
        and "viewBox" in html
        and "marksOf" in html
        and "record_evidence" in html
    )


def test_view_excludes_entities_not_yet_known_at_the_requested_time(tmp_path):
    import time

    g = fresh_graph("diagram-history")
    old = run(g.entities.create("Z Past", "Person"))
    cutoff = old.created_at.isoformat()
    time.sleep(0.02)
    run(g.entities.create("A Future", "Person"))

    empty_out = tmp_path / "empty-historical.html"
    run(dispatch(g, build_parser().parse_args(["view", "--out", str(empty_out), "--known-at", "2000-01-01"])))
    empty_html = empty_out.read_text(encoding="utf-8")
    assert "A Future" not in empty_html and "Z Past" not in empty_html and "viewBox" in empty_html

    mid_out = tmp_path / "mid-historical.html"
    run(
        dispatch(
            g, build_parser().parse_args(["view", "--out", str(mid_out), "--known-at", cutoff, "--max-nodes", "1"])
        )
    )
    mid_html = mid_out.read_text(encoding="utf-8")
    assert "Z Past" in mid_html and "A Future" not in mid_html

    empty_ns = tmp_path / "empty-ns.html"
    run(dispatch(fresh_graph("diagram-view-empty"), build_parser().parse_args(["view", "--out", str(empty_ns)])))
    assert "viewBox" in empty_ns.read_text(encoding="utf-8")


def test_html_view_escapes_every_less_than_sign_in_the_embedded_json():
    html = graph_html({"entities": [{"id": "thing:a", "type": "Thing", "name": "see <!--<script> tag"}]})
    data = html.split("const data=", 1)[1].split(",svg=document", 1)[0]
    assert "<" not in data and '"name": "see \\u003c!--\\u003cscript> tag"' in data


def test_html_view_draws_self_relations_alternatives_and_about_entities():
    html = graph_html({})
    assert "loop=x1===x2&&y1===y2" in html
    assert "'alternative'" in html and "'about'" in html


def test_html_view_gives_each_self_relation_of_an_entity_its_own_loop():
    html = graph_html({})
    assert "loops.set(r.from_entity,nth+1)" in html
    assert "cy=80+24*nth" in html and "y1-69-18*nth" in html


def test_html_viewbox_width_fits_the_drawn_self_relation_curve_and_keeps_its_width_through_12_loops():
    html = graph_html({})
    assert "cx=50+16*nth,cy=80+24*nth" in html
    assert "${x1-cx} ${y1-cy} ${x1+cx} ${y1-cy}" in html
    assert "Math.max(80,20+5*(loops.get(id)||0))" in html
    x1, y1 = 120, 100
    for n in (1, 10, 12, 13, 23, 60, 200):
        padding = max(80, 20 + 5 * n)
        min_x, max_x = min(0, x1 - padding), max(400, x1 + padding)
        min_y, max_y = min(0, y1 - 62 - 18 * n), max(260, y1 + 80)
        if n <= 12:
            assert (min_x, max_x) == (0, 400)
        for nth in range(n):
            cx, cy = 50 + 16 * nth, 80 + 24 * nth
            points = [(x1 - 12, y1 - 21), (x1 - cx, y1 - cy), (x1 + cx, y1 - cy), (x1 + 12, y1 - 21)]
            for step in range(65):
                t = step / 64
                u = 1 - t
                x = sum(w * p[0] for w, p in zip((u**3, 3 * u**2 * t, 3 * u * t**2, t**3), points, strict=True))
                y = sum(w * p[1] for w, p in zip((u**3, 3 * u**2 * t, 3 * u * t**2, t**3), points, strict=True))
                assert min_x <= x <= max_x
                assert min_y <= y <= max_y


def test_historical_view_drops_evidence_its_context_records_do_not_cite(tmp_path):
    import time

    g = fresh_graph("diagram-history-evidence")
    notes = " ".join(f"word{i}" for i in range(300))
    facts = {"entities": [{"type": "Thing", "name": f"thing {i}", "properties": {"note": notes}} for i in range(30)]}
    run(g.insert.facts(facts, source_id="src:early"))
    time.sleep(0.02)
    cutoff = datetime.now(timezone.utc).isoformat()
    time.sleep(0.02)
    run(g.insert.facts(facts, source_id="src:late"))
    out = tmp_path / "known.html"
    run(dispatch(g, build_parser().parse_args(["view", "--out", str(out), "--known-at", cutoff])))
    html = out.read_text(encoding="utf-8")
    assert "src:early" in html and "src:late" not in html

    g = fresh_graph("diagram-as-of-evidence")
    run(
        g.insert.facts(
            {
                "entities": [{"type": "Person", "name": "Ada"}, {"type": "Machine", "name": "Engine"}],
                "relations": [
                    {
                        "from_entity": "person:ada",
                        "type": "BUILT",
                        "to_entity": "machine:engine",
                        "event_time": "2024-06-01T00:00:00Z",
                    }
                ],
            },
            source_id="src:now",
        )
    )
    run(dispatch(g, build_parser().parse_args(["view", "--out", str(out), "--as-of", "2024-07-01"])))
    html = out.read_text(encoding="utf-8")
    assert "Ada" in html and "src:now" not in html
