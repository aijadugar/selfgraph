import subprocess
import sys

import pytest

from selfgraph.code._model import SourceFile, Span
from selfgraph.code._parse import parse_file


def parse(text):
    """Parse an inline Python source, skipping the test when the Python grammar is not installed.

    @param text (str): the source.
    @return (FileModel): the parsed file.
    """
    pytest.importorskip("tree_sitter_python")
    return parse_file(SourceFile(0, "m.py", "m.py", "python", text))


def test_nested_declarations_get_qualified_names_and_functions_in_classes_become_methods():
    text = "class A:\n    def f(self):\n        def g():\n            pass\n    class B:\n        def h(self): ...\n\n"
    out = parse(text + "def top():\n    pass\n")
    assert [(d.kind, d.name, d.qualified, d.parent) for d in out.declarations] == [
        ("class", "A", "A", None),
        ("method", "f", "A.f", 0),
        ("function", "g", "A.f.g", 1),
        ("class", "B", "A.B", 0),
        ("method", "h", "A.B.h", 3),
        ("function", "top", "top", None),
    ]
    assert out.lines == 10


def test_object_literal_methods_are_named_by_what_holds_the_object():
    pytest.importorskip("tree_sitter_javascript")
    text = "const a = { act() {} }\nconst b = { act() {}, x: { y() {} } }\nmodule.exports = { q() {} }\nf({ z() {} })\n"
    out = parse_file(SourceFile(0, "m.js", "m.js", "javascript", text))
    assert [d.qualified for d in out.declarations] == ["a.act", "b.act", "b.x.y", "module.exports.q", "z"]
    text = "module.\n  // the api\n  exports /* é */ = { q() {}, [\n'k'\n]: { r() {} } }\na\n  ?.b['x\\\n y'].c = { s() {} }\n"
    out = parse_file(SourceFile(0, "m.js", "m.js", "javascript", text))
    names = ["module.exports.q", "module.exports.[ 'k' ].r", "a?.b['x\\ y'].c.s"]
    assert ([d.qualified for d in out.declarations], [n.code for n in out.notices if n.code == "invalid_name"]) == (
        names,
        [],
    )


def test_a_rust_use_list_names_one_module_per_path():
    pytest.importorskip("tree_sitter_rust")
    text = "use std::{fs, io::{self, Read as R}};\nuse crate::{a::b /* c */};\n"
    out = parse_file(SourceFile(0, "m.rs", "m.rs", "rust", text))
    assert [m.module for m in out.modules] == ["std::fs", "std::io", "std::io::Read", "crate::a::b"]


def test_spans_count_code_points_not_bytes():
    text = "s = '\U0001f600\U0001f600'\nclass C: '\U0001f600'\ndef caf\u00e9():\n    return '\U0001f600'\n"
    out = parse(text)
    assert [d.span for d in out.declarations] == [
        Span(start=9, end=21, line=2, column=1, end_line=2, end_column=13),
        Span(start=22, end=48, line=3, column=1, end_line=4, end_column=15),
    ]
    assert [text[d.span.start : d.span.end] for d in out.declarations] == [d.excerpt for d in out.declarations]


def test_signature_and_excerpt_are_cut_to_their_bounds_in_code_points():
    out = parse(
        "def f(a='" + "\U0001f600" * 600 + "'):\n    return '" + "\u00e9" * 2500 + "'\ndef g():  \t\n    pass\n"
    )
    first, second = out.declarations
    assert len(first.signature) == 500 and first.signature.startswith("def f(a='\U0001f600")
    assert len(first.excerpt) == 2400 and first.excerpt.endswith("\u00e9")
    assert (second.signature, second.excerpt) == ("def g():", "def g():  \t\n    pass")


def test_core_package_imports_without_the_grammar_runtime():
    script = (
        "import sys; sys.modules['tree_sitter'] = None\n"
        "import selfgraph\n"
        "from selfgraph.code._parse import available\n"
        "print(available('python'))\n"
    )
    out = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, timeout=60)
    assert (out.returncode, out.stdout.strip()) == (0, "False")


def test_a_csharp_file_scoped_namespace_qualifies_the_rest_of_the_file_like_a_block_namespace():
    pytest.importorskip("tree_sitter_c_sharp")
    scoped = "using System;\nnamespace Acme.Orders;\n\npublic class Order\n{\n    public int Total() { return 1; }\n}\n"
    block = (
        "namespace Acme.Orders\n{\n    public class Order\n    {\n        public int Total() { return 1; }\n    }\n}\n"
    )
    for text in (scoped, block):
        out = parse_file(SourceFile(0, "o.cs", "o.cs", "c_sharp", text))
        assert [(d.kind, d.qualified, d.parent) for d in out.declarations] == [
            ("namespace", "Acme.Orders", None),
            ("class", "Acme.Orders.Order", 0),
            ("method", "Acme.Orders.Order.Total", 1),
        ]
        assert out.declarations[0].span.end >= out.declarations[2].span.end
