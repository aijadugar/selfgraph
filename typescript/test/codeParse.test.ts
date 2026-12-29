import { describe, expect, it } from "vitest";
import type { FileModel } from "../src/code/model.js";
import { available, parseFile } from "../src/code/parse.js";

const JAVASCRIPT = available("javascript");
const RUST = available("rust");

/**
 * Parse an inline Python source.
 *
 * @param text (string): the source.
 * @return (Promise<FileModel>): the parsed file.
 */
function parse(text: string): Promise<FileModel> {
  return parseFile({ root: 0, path: "m.py", source_id: "m.py", language: "python", text });
}

describe.skipIf(!available("c_sharp"))("C# namespaces", () => {
  it("qualifies the rest of the file under a C# file-scoped namespace like a block namespace", async () => {
    const scoped =
      "using System;\nnamespace Acme.Orders;\n\npublic class Order\n{\n    public int Total() { return 1; }\n}\n";
    const block =
      "namespace Acme.Orders\n{\n    public class Order\n    {\n        public int Total() { return 1; }\n    }\n}\n";
    for (const text of [scoped, block]) {
      const out = await parseFile({ root: 0, path: "o.cs", source_id: "o.cs", language: "c_sharp", text });
      expect(out.declarations.map((d) => [d.kind, d.qualified, d.parent])).toEqual([
        ["namespace", "Acme.Orders", null],
        ["class", "Acme.Orders.Order", 0],
        ["method", "Acme.Orders.Order.Total", 1],
      ]);
      expect(out.declarations[0]!.span.end).toBeGreaterThanOrEqual(out.declarations[2]!.span.end);
    }
  });
});

it("gives nested declarations qualified names and turns functions in classes into methods", async () => {
  const text =
    "class A:\n    def f(self):\n        def g():\n            pass\n    class B:\n        def h(self): ...\n\n";
  const out = await parse(`${text}def top():\n    pass\n`);
  expect(out.declarations.map((d) => [d.kind, d.name, d.qualified, d.parent])).toEqual([
    ["class", "A", "A", null],
    ["method", "f", "A.f", 0],
    ["function", "g", "A.f.g", 1],
    ["class", "B", "A.B", 0],
    ["method", "h", "A.B.h", 3],
    ["function", "top", "top", null],
  ]);
  expect(out.lines).toBe(10);
});

it.skipIf(!JAVASCRIPT)("names object literal methods by what holds the object", async () => {
  const text =
    "const a = { act() {} }\nconst b = { act() {}, x: { y() {} } }\nmodule.exports = { q() {} }\nf({ z() {} })\n";
  const out = await parseFile({ root: 0, path: "m.js", source_id: "m.js", language: "javascript", text });
  expect(out.declarations.map((d) => d.qualified)).toEqual(["a.act", "b.act", "b.x.y", "module.exports.q", "z"]);
  const split =
    "module.\n  // the api\n  exports /* é */ = { q() {}, [\n'k'\n]: { r() {} } }\na\n  ?.b['x\\\n y'].c = { s() {} }\n";
  const lines = await parseFile({ root: 0, path: "m.js", source_id: "m.js", language: "javascript", text: split });
  const names = ["module.exports.q", "module.exports.[ 'k' ].r", "a?.b['x\\ y'].c.s"];
  expect(lines.declarations.map((d) => d.qualified)).toEqual(names);
  expect(lines.notices.filter((n) => n.code === "invalid_name")).toEqual([]);
});

it.skipIf(!RUST)("names one module per path of a Rust use list", async () => {
  const text = "use std::{fs, io::{self, Read as R}};\nuse crate::{a::b /* c */};\n";
  const out = await parseFile({ root: 0, path: "m.rs", source_id: "m.rs", language: "rust", text });
  expect(out.modules.map((m) => m.module)).toEqual(["std::fs", "std::io", "std::io::Read", "crate::a::b"]);
});

it("counts spans in code points, not UTF-16 units", async () => {
  const text = "s = '\u{1f600}\u{1f600}'\nclass C: '\u{1f600}'\ndef caf\u00e9():\n    return '\u{1f600}'\n";
  const out = await parse(text);
  expect(out.declarations.map((d) => d.span)).toEqual([
    { start: 9, end: 21, line: 2, column: 1, end_line: 2, end_column: 13 },
    { start: 22, end: 48, line: 3, column: 1, end_line: 4, end_column: 15 },
  ]);
  const points = Array.from(text);
  expect(out.declarations.map((d) => points.slice(d.span.start, d.span.end).join(""))).toEqual(
    out.declarations.map((d) => d.excerpt),
  );
});

it("cuts the signature and excerpt to their bounds in code points", async () => {
  const out = await parse(
    `def f(a='${"\u{1f600}".repeat(600)}'):\n    return '${"\u00e9".repeat(2500)}'\ndef g():  \t\n    pass\n`,
  );
  const [first, second] = out.declarations;
  expect([Array.from(first!.signature).length, first!.signature.startsWith("def f(a='\u{1f600}")]).toEqual([500, true]);
  expect([Array.from(first!.excerpt).length, first!.excerpt.endsWith("\u00e9")]).toEqual([2400, true]);
  expect([second!.signature, second!.excerpt]).toEqual(["def g():", "def g():  \t\n    pass"]);
});

it("reports which grammars are installed", () => {
  expect(available("python")).toBe(true);
  expect(available("swift")).toBe(false);
});
