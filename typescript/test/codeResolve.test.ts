import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { LANGUAGES as TABLE } from "../src/code/languages.js";
import { available, parseFile } from "../src/code/parse.js";
import { KuzuStore, type Relation, type SelfGraph } from "../src/index.js";
import { freshGraphs, KUZU_SPEC, type StoreSpec, tempDir, tempKuzu } from "./helpers.js";

const RESOLVE = fileURLToPath(new URL("../../tests/fixtures/code-resolve", import.meta.url));
const SELF = fileURLToPath(new URL("../../tests/fixtures/code-self", import.meta.url));
const WRAPPED = fileURLToPath(new URL("../../tests/fixtures/code-wrapped", import.meta.url));
const TYPES = fileURLToPath(new URL("../../tests/fixtures/code-types", import.meta.url));
const NARROW = fileURLToPath(new URL("../../tests/fixtures/code-narrow", import.meta.url));
const CALLBACKS = fileURLToPath(new URL("../../tests/fixtures/code-callbacks", import.meta.url));
const CPP = fileURLToPath(new URL("../../tests/fixtures/code-cpp", import.meta.url));
const SCRIPTS = fileURLToPath(new URL("../../tests/fixtures/code-ruby-php", import.meta.url));
const GO = fileURLToPath(new URL("../../tests/fixtures/code-go", import.meta.url));
const GO_METHODS = fileURLToPath(new URL("../../tests/fixtures/code-go-methods", import.meta.url));
const RUST = fileURLToPath(new URL("../../tests/fixtures/code-rust", import.meta.url));
const JVM = fileURLToPath(new URL("../../tests/fixtures/code-jvm", import.meta.url));
const SCALA_CSHARP = fileURLToPath(new URL("../../tests/fixtures/code-scala-csharp", import.meta.url));
const NO_JVM = !available("java") || !available("kotlin");
const NO_SCALA_CSHARP = !available("scala") || !available("c_sharp");
const NESTED =
  "def helper():\n    return 1\n\n\ndef outer():\n    def helper():\n        return 2\n\n    return helper()\n\n\n" +
  "def run(helper, service):\n    service.save()\n    return helper()\n";
const TYPED =
  "function helper(): number {\n  return 1;\n}\nclass Box {}\nexport function make(run: () => void): Box {\n" +
  "  const inner = () => helper();\n  run();\n  inner();\n  return new Box();\n}\n";
const SHADOWED = {
  "a.py":
    "def load(*args):\n    return args\n\n\ndef used():\n    return load()\n\n\ndef inner_import():\n    from json import load\n\n    return load()\n\n\ndef comprehension(xs):\n    return [load() for load in xs], {load: load(v) for load, v in xs}\n\n\ndef variadic(*load):\n    return load()\n\n\ndef keywords(**load):\n    return load()\n\n\ndef lambdas():\n    return lambda load: load()\n\n\ndef matched(v):\n    match v:\n        case [load, *_]:\n            return load()\n\n\ndef walrus(xs):\n    ys = [(load := x) for x in xs]\n    return load()\n\n\ndef nested(xs):\n    ys = [{(load := x) for x in row} for row in xs]\n    return load()\n\n\ndef in_lambda(xs):\n    pick = lambda: [(load := x) for x in xs]\n    return load()\n",
  "b.ts":
    "export function save() {}\nexport function used() {\n  save();\n}\nexport function props({ save }: any) {\n  save();\n}\nexport function rest(...save: any[]) {\n  save();\n}\nexport const single = save => save();\nexport function* yielded(save: any) {\n  save();\n}\nexport function caught() {\n  try {\n  } catch (save) {\n    save();\n  }\n  save();\n}\n",
  "c.go":
    "package c\n\nfunc load() {}\n\nfunc used() { load() }\n\nfunc picked(v any) {\n\tswitch load := v.(type) {\n\tcase func():\n\t\tload()\n\t}\n}\n\nfunc received(c chan func()) {\n\tselect {\n\tcase load := <-c:\n\t\tload()\n\t}\n}\n\ntype Worker struct{}\n\nfunc (w Worker) Run() {}\n\nfunc assigned(c chan Worker) {\n\tvar w Worker\n\tselect {\n\tcase w = <-c:\n\t\tw.Run()\n\t}\n}\n",
  "d.rs":
    "fn load() {}\nfn used() { load(); }\nfn some(f: X) { if let Some(load) = f { load(); } }\nfn each(f: X) { while let Some(load) = f { load(); } }\nfn arm(f: X) { match f { Some(load) => load(), _ => {} } }\nfn closure() { let z = |load| load(); }\n",
};
const RESOLVED = [
  ["CALLS", "method:py/basic/a.py:widget.run", "function:py/basic/a.py:helper"],
  ["CONSTRUCTS", "method:py/basic/a.py:service.__init__", "class:py/basic/a.py:widget"],
  ["CONSTRUCTS", "function:py/basic/main.py:main", "class:py/basic/a.py:widget"],
  ["CALLS", "function:py/basic/main.py:main", "function:py/basic/a.py:helper"],
  ["CALLS", "function:py/basic/main.py:nested", "function:py/basic/main.py:nested.helper"],
  ["IMPORTS", "file:py/basic/main.py", "file:py/basic/a.py"],
  ["IMPORTS", "file:py/basic/main.py", "file:py/basic/b/util.py"],
  ["CALLS", "function:py/pkg/user.py:main", "function:py/pkg/impl.py:run"],
  ["IMPORTS", "file:py/pkg/user.py", "file:py/pkg/db.py"],
  ["IMPORTS", "file:py/pkg/__init__.py", "file:py/pkg/impl.py"],
  ["IMPORTS", "file:ts/app.ts", "file:ts/lib/widget.ts"],
  ["IMPORTS", "file:ts/app.ts", "file:ts/lib/helpers.ts"],
  ["REEXPORTS", "file:ts/lib/index.ts", "file:ts/lib/widget.ts"],
  ["REEXPORTS", "file:ts/lib/index.ts", "file:ts/lib/helpers.ts"],
  ["CONSTRUCTS", "function:ts/app.ts:main", "class:ts/lib/widget.ts:widget"],
  ["CALLS", "function:ts/app.ts:main", "function:ts/lib/widget.ts:make"],
  ["CALLS", "function:js/main.js:total", "function:js/math.js:add"],
];
const MEMBERS = [
  ["CALLS", "method:py/basic/a.py:widget.run", "method:py/basic/a.py:widget.render", "member"],
  ["CALLS", "function:py/basic/main.py:main", "function:py/basic/b/util.py:tweak", "import"],
  ["CALLS", "function:py/pkg/user.py:main", "function:py/pkg/db.py:history", "import"],
  ["EXTENDS", "class:py/inherit/dog.py:dog", "class:py/inherit/base.py:animal", "import"],
  ["CALLS", "method:py/inherit/dog.py:dog.bark", "method:py/inherit/base.py:animal.speak", "member"],
  ["IMPLEMENTS", "class:ts/app.ts:service", "interface:ts/app.ts:runner", "scope"],
  ["CALLS", "function:ts/app.ts:main", "function:ts/lib/helpers.ts:helper", "import"],
  ["CALLS", "method:ts/lib/widget.ts:widget.run", "method:ts/lib/widget.ts:widget.render", "member"],
];
const FLOWS = [
  ["method:py/basic/a.py:service.go", "method:py/basic/a.py:widget.run"],
  ["function:py/basic/main.py:main", "method:py/basic/a.py:widget.run"],
  ["function:py/basic/main.py:handle", "method:py/basic/a.py:widget.render"],
  ["function:py/flow/app.py:run", "method:py/flow/factory.py:engine.start"],
  ["method:py/flow/app.py:service.go", "method:py/flow/factory.py:engine.start"],
  ["function:py/flow/typed.py:narrow", "method:py/flow/typed.py:item.run"],
  ["method:ts/app.ts:service.run", "method:ts/lib/widget.ts:widget.run"],
  ["method:ts/app.ts:service.run", "method:ts/lib/widget.ts:widget.render"],
  ["function:ts/app.ts:main", "method:ts/lib/widget.ts:widget.run"],
  ["function:ts/app.ts:main", "method:ts/app.ts:service.run"],
];
const AMBIGUOUS =
  "class A:\n    def go(self):\n        return 1\n\n\nclass B:\n    def go(self):\n        return 2\n\n\n" +
  "def pick(flag):\n    x = A()\n    if flag:\n        x = B()\n    return x.go()\n\n\n" +
  "def alias():\n    f = pick\n    return f(True)\n";
const JAVA =
  "class Base {\n  void ping() {}\n}\n\nclass Box extends Base {\n  void a() {\n    b();\n    ping();\n  }\n\n  void b() {}\n}\n";
const SUPER =
  "class A {\n  hi(): number {\n    return 1;\n  }\n}\n\nclass B extends A {\n  constructor() {\n    super();\n  }\n\n" +
  "  hi(): number {\n    return super.hi() + this.hi();\n  }\n}\n";
const HERITAGE =
  "interface Store {\n  open(): void;\n  close(): void;\n}\n\nclass Base {\n  open(): void {}\n}\n\n" +
  "class Disk extends Base implements Store {\n  open(): void {\n    super.open();\n  }\n\n" +
  "  close(): void {\n    super.close();\n  }\n}\n\nclass Memory implements Store {\n  constructor() {\n" +
  "    super();\n  }\n\n  open(): void {}\n\n  close(): void {}\n}\n";
const STATIC_MEMBER =
  'class Base {\n  static run(): string {\n    return "base";\n  }\n}\n\n' +
  'class Worker extends Base {\n  run(): string {\n    return "worker";\n  }\n}\n\n' +
  "export function use(): string {\n  const callback = Worker.run;\n  return callback();\n}\n";
const SELF_COPY =
  "function helper(): void {}\n\n" +
  "export function use(): void {\n  let callback = helper;\n  callback = callback;\n  callback();\n}\n";
const LANGUAGES = [
  ["CALLS", "function:ts/app.ts:main", "method:ts/lib/widget.ts:widget.render", "member"],
  ["CALLS", "method:py/inherit/dog.py:dog.__init__", "method:py/inherit/base.py:animal.__init__", "member"],
  ["IMPORTS", "file:ts/app.ts", "file:ts/lib/index.ts", "path"],
  ["IMPORTS", "file:go/app/b.go", "file:go/util/util.go", "path"],
  ["CALLS", "function:go/app/b.go:main", "function:go/app/a.go:helper", "scope"],
  ["CONSTRUCTS", "function:go/app/b.go:main", "struct:go/app/a.go:widget", "scope"],
  ["CALLS", "function:go/app/b.go:use", "method:go/app/a.go:widget.run", "member"],
  ["CALLS", "method:go/app/b.go:server.start", "method:go/util/util.go:store.save", "member"],
  ["CALLS", "method:go/app/b.go:server.listen", "function:go/util/util.go:newstore", "import"],
  ["CALLS", "function:rust/src/app.rs:main", "method:rust/src/widget.rs:widget.new", "import"],
  ["CALLS", "function:rust/src/app.rs:main", "function:rust/src/widget.rs:helper", "import"],
  ["CALLS", "method:rust/src/widget.rs:widget.draw", "method:rust/src/widget.rs:widget.helper", "member"],
  ["IMPLEMENTS", "struct:rust/src/widget.rs:widget", "interface:rust/src/widget.rs:draw", "scope"],
  ["EXTENDS", "class:java/app/service.java:service", "class:java/app/widget.java:widget", "scope"],
  ["CALLS", "method:java/app/service.java:service.go", "method:java/app/gadget.java:gadget.tick", "member"],
  ["EXTENDS", "class:ruby/dog.rb:dog", "class:ruby/animal.rb:animal", "scope"],
  ["CONSTRUCTS", "method:ruby/dog.rb:dog.make", "class:ruby/animal.rb:animal", "scope"],
  ["CALLS", "method:ruby/dog.rb:dog.bark", "method:ruby/animal.rb:animal.speak", "member"],
  ["CALLS", "method:kotlin/widget.kt:widget.run", "method:kotlin/widget.kt:widget.render", "member"],
  ["CALLS", "method:php/widget.php:widget.run", "method:php/widget.php:widget.render", "member"],
  ["CALLS", "method:cpp/kernel.cu:tensor.size", "method:cpp/kernel.cu:tensor.rows", "member"],
  ["IMPLEMENTS", "class:csharp/shapes.cs:shapes.square", "interface:csharp/shapes.cs:shapes.ishape", "scope"],
  ["CALLS", "method:csharp/shapes.cs:shapes.board.total", "method:csharp/shapes.cs:shapes.square.area", "member"],
];
const ONE_DEFINITION = [
  [
    "ruby",
    "rb",
    "class Helper\nend\n",
    "def run\n  Helper.new\nend\n",
    "CONSTRUCTS method:one/b.rb:run class:one/a.rb:helper",
  ],
  [
    "c",
    "c",
    "int helper(void) { return 1; }\nstatic int hidden(void) { return 2; }\n",
    "int run(void) { return helper() + hidden(); }\n",
    "CALLS function:one/b.c:run function:one/a.c:helper",
  ],
  [
    "cpp",
    "cpp",
    "int helper() { return 1; }\nstatic int hidden() { return 2; }\n",
    "int run() { return helper() + hidden(); }\n",
    "CALLS function:one/b.cpp:run function:one/a.cpp:helper",
  ],
  [
    "php",
    "php",
    "<?php\nfunction helper() { return 1; }\n",
    "<?php\nfunction run() { return helper(); }\n",
    "CALLS function:one/b.php:run function:one/a.php:helper",
  ],
] as const;
const LUA =
  "local M = {}\n\nfunction M.helper()\n  return 1\nend\n\nfunction M.twice()\n  return M.helper() * 2\nend\n\n" +
  "function M:size()\n  return 2\nend\n\nreturn M\n";
const REFUSED = [
  "function:py/basic/main.py:mystery",
  "function:py/basic/main.py:save_all",
  "function:py/basic/main.py:shadowed",
  "function:ts/app.ts:untyped",
];

/**
 * List a graph's current relations.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<Relation[]>): the relations.
 */
async function relations(g: SelfGraph): Promise<Relation[]> {
  const out: Relation[] = [];
  for await (const r of g.relations.iterate()) out.push(r);
  return out;
}

/**
 * List a graph's resolved relations as "TYPE from to resolution" lines.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<string[]>): the lines.
 */
async function resolved(g: SelfGraph): Promise<string[]> {
  return (await relations(g))
    .filter((r) => "resolution" in r.properties)
    .map((r) => [r.type, r.from_entity, r.to_entity, r.properties.resolution].join(" "));
}

/**
 * A Kuzu spec on a database of its own, so one block's graphs do not fill the buffer pool of the next.
 *
 * @return (StoreSpec): the spec, with the database closed and removed after the block.
 */
function ownKuzu(): StoreSpec {
  const path = tempKuzu("sg-code-resolve-");
  return { ...KUZU_SPEC, make: () => new KuzuStore(path, { buffer_pool_size: 128 << 20 }) };
}

describe.skipIf(!available("go"))("Go call resolution", () => {
  const open = freshGraphs(ownKuzu(), "code_go");

  it.skipIf(!available("go"))("links calls through a Go alias to the methods of the type it stands for", async () => {
    const root = tempDir("sg-code-go-alias-");
    const files = {
      "go.mod": "module ex.com/x\n\ngo 1.21\n",
      "a/a.go":
        "package a\n\ntype Inner struct{}\nfunc (Inner) Ping() {}\n" +
        "type Server struct{ in Inner }\nfunc (s *Server) Run() {}\ntype A = Server\n" +
        "type P = *Server\ntype AA = A\ntype D Server\ntype AD = D\nfunc (D) Own() {}\n" +
        "func (a *A) Via() {}\ntype Holder struct{ s A }\ntype Emb struct{ P }\n" +
        "func made() A { return A{} }\n" +
        "func use(a A, p P, aa *AA, h Holder, e Emb, ad AD, d D, s Server) {\n\ta.Run()\n" +
        "\tp.Run()\n\taa.Run()\n\th.s.Run()\n\te.Run()\n\tmade().Run()\n\ta.in.Ping()\n\tvar v A\n" +
        "\tv.Run()\n\tw := &A{}\n\tw.Run()\n\tad.Own()\n\ts.Via()\n\td.Run()\n\tad.Run()\n\td.in.Ping()\n}\n",
      "b/b.go":
        'package b\n\nimport q "ex.com/x/a"\ntype L = q.A\nfunc use(a q.A, l L) {\n\ta.Run()\n' + "\tl.Run()\n}\n",
      "c/c.go":
        'package c\n\nimport q "ex.com/x/a"\n\ntype Base struct{ deep q.Inner }\nfunc (*Base) Stop() {}\nfunc (*Base) Halt() {}\n' +
        "type Wrap struct{ *Base; in q.Inner; Halt func() }\nfunc (Wrap) Mine() {}\n" +
        "type W Wrap\ntype WW W\ntype Ref *Wrap\ntype Box struct{ W }\ntype Loop Again\ntype Again Loop\n" +
        "func use(w W, ww WW, r Ref, b Box, p *WW, l Loop) {\n\tw.in.Ping()\n\tww.in.Ping()\n\tr.in.Ping()\n" +
        "\tb.in.Ping()\n\tp.in.Ping()\n\tw.deep.Ping()\n\tw.Stop()\n\tww.Stop()\n\tb.Stop()\n\tp.Stop()\n" +
        "\tw.Halt()\n\tw.Mine()\n\tl.in.Ping()\n}\n",
    };
    for (const dir of ["a", "b", "c"]) mkdirSync(join(root, dir));
    for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
    const g = open();
    await g.code.index(root);
    const calls = (await relations(g)).filter((r) => r.type === "CALLS");
    const lines = calls.map((r) => `${r.from_entity} ${r.to_entity} ${r.properties.lines}`).sort();
    expect(lines).toEqual([
      "function:a/a.go:use function:a/a.go:made 23",
      "function:a/a.go:use method:a/a.go:a.via 30",
      "function:a/a.go:use method:a/a.go:d.own 29",
      "function:a/a.go:use method:a/a.go:inner.ping 24,33",
      "function:a/a.go:use method:a/a.go:server.run 18,19,20,21,22,23,26,28",
      "function:b/b.go:use method:a/a.go:server.run 6,7",
      "function:c/c.go:use method:a/a.go:inner.ping 17,18,19,20,21,22",
      "function:c/c.go:use method:c/c.go:base.stop 23,24,25,26",
    ]);
  });

  it("links types to the interfaces their methods satisfy", async () => {
    const g = open();
    await g.code.index(GO_METHODS);
    expect((await resolved(g)).filter((line) => !/^(IMPORTS|CONSTRUCTS)/.test(line)).sort()).toEqual([
      "CALLS function:model/model.go:lock method:model/model.go:sealed.seal member",
      "CALLS function:store/more.go:run method:model/model.go:closer.close member",
      "CALLS function:store/more.go:run method:model/model.go:keeper.keep member",
      "CALLS function:store/more.go:run method:model/model.go:lister.all member",
      "EXTENDS interface:model/model.go:keeper interface:model/model.go:closer scope",
      "EXTENDS struct:store/disk.go:cached struct:store/disk.go:disk scope",
      "EXTENDS struct:store/disk.go:held struct:store/disk.go:disk scope",
      "EXTENDS struct:store/disk.go:hidden struct:store/disk.go:disk scope",
      "EXTENDS struct:store/disk.go:local struct:store/disk.go:disk scope",
      "EXTENDS struct:store/disk.go:pair struct:store/disk.go:disk scope",
      "EXTENDS struct:store/disk.go:pair struct:store/more.go:other scope",
      "EXTENDS struct:store/disk.go:sub struct:model/model.go:base import",
      "IMPLEMENTS struct:model/model.go:base interface:model/model.go:sealed methods",
      "IMPLEMENTS struct:model/model.go:base type:model/model.go:locked methods",
      "IMPLEMENTS struct:store/disk.go:cached interface:model/model.go:closer methods",
      "IMPLEMENTS struct:store/disk.go:cached interface:model/model.go:keeper methods",
      "IMPLEMENTS struct:store/disk.go:cached interface:model/model.go:lister methods",
      "IMPLEMENTS struct:store/disk.go:disk interface:model/model.go:closer methods",
      "IMPLEMENTS struct:store/disk.go:disk interface:model/model.go:keeper methods",
      "IMPLEMENTS struct:store/disk.go:disk interface:model/model.go:lister methods",
      "IMPLEMENTS struct:store/disk.go:held interface:model/model.go:closer methods",
      "IMPLEMENTS struct:store/disk.go:held interface:model/model.go:keeper methods",
      "IMPLEMENTS struct:store/disk.go:held interface:model/model.go:lister methods",
      "IMPLEMENTS struct:store/disk.go:hidden interface:model/model.go:lister methods",
      "IMPLEMENTS struct:store/disk.go:local interface:model/model.go:closer methods",
      "IMPLEMENTS struct:store/disk.go:local interface:model/model.go:keeper methods",
      "IMPLEMENTS struct:store/disk.go:own interface:model/model.go:sizer methods",
      "IMPLEMENTS struct:store/disk.go:sub interface:model/model.go:sealed methods",
      "IMPLEMENTS struct:store/disk.go:sub type:model/model.go:locked methods",
      "IMPLEMENTS struct:store/more.go:box interface:model/model.go:closer methods",
      "IMPLEMENTS struct:store/more.go:other interface:model/model.go:closer methods",
    ]);
    const listed = (await relations(g)).filter((r) => r.from_entity === "interface:model/model.go:keeper");
    expect(listed.map((r) => r.to_entity)).toContain("method:model/model.go:keeper.keep");
  });

  it("resolves calls through versioned modules, literals, assertions, and embedding", async () => {
    const g = open();
    await g.code.index(GO);
    expect((await resolved(g)).filter((line) => !line.startsWith("IMPORTS")).sort()).toEqual(
      [
        "CALLS function:mw/mw.go:wrap function:shop.go:newrouter import",
        "CALLS function:mw/mw.go:wrap method:shop.go:router.use member",
        "CALLS function:reset.go:reset method:shop.go:router.use member",
        "EXTENDS struct:shop.go:fancy struct:shop.go:writer scope",
        "CONSTRUCTS function:shop.go:newrouter struct:shop.go:router scope",
        "CALLS function:shop.go:load method:shop.go:router.use member",
        "CALLS function:shop.go:load method:shop.go:writer.flush member",
        "CALLS function:shop.go:each method:shop.go:router.use member",
        "CONSTRUCTS file:state.go struct:shop.go:router scope",
      ].sort(),
    );
  });
});

describe.skipIf(!available("rust"))("Rust call resolution", () => {
  const open = freshGraphs(ownKuzu(), "code_rust");

  it("joins module paths with a slash for a language with anchors and no separator", async () => {
    const modules = TABLE.get("rust")!.resolve!.modules!;
    const separator = modules.separator;
    delete modules.separator;
    try {
      const text = "use crate::{inner::{helper}};\n";
      const model = await parseFile({ root: 0, path: "src/lib.rs", source_id: "src/lib.rs", language: "rust", text });
      expect(model.bindings.map((b) => b.value)).toEqual(["crate/inner#helper"]);
      const g = open();
      await g.code.index(RUST);
      expect(await resolved(g)).toContain("CALLS function:src/lib.rs:small.add function:src/lib.rs:helper import");
    } finally {
      modules.separator = separator;
    }
  });

  it("resolves calls through the crate name, modules, and trait bounds", async () => {
    const g = open();
    await g.code.index(RUST);
    expect((await resolved(g)).filter((line) => line.startsWith("IMPORTS")).sort()).toEqual(
      [
        "IMPORTS file:src/lib.rs file:src/buf.rs path",
        "IMPORTS file:tests/parse.rs file:src/parse.rs path",
        "IMPORTS file:src/nested.rs file:src/parse.rs path",
        "IMPORTS file:src/nested.rs file:src/units.rs path",
        "IMPORTS file:src/nested.rs file:src/units/deep.rs path",
      ].sort(),
    );
    expect((await resolved(g)).filter((line) => !line.startsWith("IMPORTS")).sort()).toEqual(
      [
        "CALLS function:cli/src/main.rs:main function:cli/src/main.rs:helper import",
        "CALLS method:src/buf.rs:chain.left method:src/buf.rs:buf.remaining member",
        "CALLS function:src/buf.rs:total method:src/buf.rs:buf.remaining member",
        "CALLS function:src/buf.rs:total function:src/lib.rs:helper import",
        "CALLS function:src/lib.rs:small.add function:src/lib.rs:helper import",
        "CALLS function:src/lib.rs:small.twice function:src/lib.rs:small.add scope",
        "CALLS function:tests/parse.rs:parse method:src/parse.rs:parser.new import",
        "CALLS function:tests/parse.rs:parse method:src/parse.rs:parser.next member",
        "CALLS function:tests/parse.rs:parse method:src/parse.rs:parser.done member",
        "CALLS function:tests/parse.rs:parse function:src/lib.rs:helper import",
        "CALLS function:src/nested.rs:run function:src/units.rs:one import",
        "CALLS function:src/nested.rs:run function:src/units.rs:two import",
        "CALLS function:src/nested.rs:run function:src/units.rs:five import",
        "CALLS function:src/nested.rs:run function:src/units/deep.rs:three import",
        "CALLS function:src/nested.rs:run function:src/units/deep.rs:four import",
        "CALLS function:src/nested.rs:run method:src/parse.rs:parser.new import",
      ].sort(),
    );
  });
});

describe.skipIf(NO_JVM)("Java and Kotlin call resolution", () => {
  const open = freshGraphs(ownKuzu(), "code_jvm");

  it("resolves Kotlin calls through extension functions and local functions", async () => {
    const g = open();
    await g.code.index(JVM);
    const java = "java/src/main/java/shop";
    const kotlin = "kotlin/src/main/kotlin/app";
    expect((await resolved(g)).filter((line) => line.startsWith("IMPORTS")).sort()).toEqual(
      [
        `IMPORTS file:${java}/store.java file:${java}/model/element.java path`,
        `IMPORTS file:${kotlin}/main.kt file:${kotlin}/util/helper.kt path`,
        `IMPORTS file:${kotlin}/main.kt file:${kotlin}/util/limits.kt path`,
      ].sort(),
    );
    expect((await resolved(g)).filter((line) => !line.startsWith("IMPORTS")).sort()).toEqual(
      [
        `CONSTRUCTS class:${java}/store.java:store class:${java}/model/element.java:element import`,
        `CALLS method:${java}/store.java:store.name method:${java}/model/element.java:element.settings.charset member`,
        `CALLS method:${java}/store.java:store.name method:${java}/model/element.java:element.settings member`,
        `CALLS method:${java}/store.java:store.name method:${java}/model/element.java:element.attr member`,
        `CALLS method:${java}/store.java:store.name method:${java}/model/node.java:node.attr member`,
        `EXTENDS class:${java}/model/element.java:element class:${java}/model/node.java:node scope`,
        `CONSTRUCTS method:${java}/model/element.java:element.settings class:${java}/model/element.java:element.settings member`,
        `CONSTRUCTS method:java/src/test/java/shop/storetest.java:storetest.names class:${java}/store.java:store scope`,
        `CALLS method:java/src/test/java/shop/storetest.java:storetest.names method:${java}/store.java:store.name member`,
        `CALLS method:${kotlin}/main.kt:builder.build function:${kotlin}/main.kt:builder.build.newparagraph scope`,
        `CALLS method:${kotlin}/main.kt:builder.build method:${kotlin}/main.kt:builder.newparagraph member`,
        `CALLS method:${kotlin}/main.kt:builder.build method:${kotlin}/main.kt:builder.pad member`,
        `CALLS method:${kotlin}/main.kt:builder.build method:${kotlin}/main.kt:builder.indent member`,
        `CALLS function:${kotlin}/main.kt:builder.build.depth function:${kotlin}/main.kt:builder.build.depth scope`,
        `CONSTRUCTS method:${kotlin}/main.kt:builder.build class:${kotlin}/util/helper.kt:aligninghelper import`,
        `CALLS method:${kotlin}/main.kt:builder.build method:${kotlin}/util/helper.kt:aligninghelper.align member`,
        `CALLS method:${kotlin}/main.kt:builder.build method:${kotlin}/main.kt:builder.check member`,
        `CALLS method:${kotlin}/main.kt:builder.build method:${kotlin}/util/helper.kt:string.shout import`,
        `CALLS method:${kotlin}/main.kt:builder.build method:${kotlin}/util/helper.kt:formatter.format import`,
      ].sort(),
    );
  });
});

describe.skipIf(NO_SCALA_CSHARP)("Scala and C# call resolution", () => {
  const open = freshGraphs(ownKuzu(), "code_scala_csharp");

  it("resolves calls through packages, namespaces, usings, and traits", async () => {
    const g = open();
    await g.code.index(SCALA_CSHARP);
    const scala = "scala/src/main/scala/shop";
    const test = "method:scala/src/test/scala/shop/xmltest.scala:xmltest.run";
    const render = "method:csharp/renderers/html/htmlrenderer.cs:shop.renderers.html.htmlrenderer.render";
    const text = "class:csharp/renderers/textrendererbase.cs:shop.renderers.textrendererbase";
    expect((await resolved(g)).filter((line) => !line.startsWith("IMPORTS")).sort()).toEqual(
      [
        `EXTENDS class:csharp/renderers/html/htmlrenderer.cs:shop.renderers.html.htmlrenderer ${text}#2 scope`,
        `EXTENDS ${text} class:csharp/renderers/rendererbase.cs:shop.renderers.rendererbase scope`,
        `EXTENDS ${text}#2 ${text} scope`,
        `CALLS ${render} method:csharp/renderers/textrendererbase.cs:shop.renderers.textrendererbase.write member`,
        `CALLS ${render} method:csharp/syntax/document.cs:shop.syntax.document.setdata member`,
        `CALLS ${render} method:csharp/renderers/html/links.cs:shop.renderers.html.links.escape import`,
        `CALLS ${render} method:csharp/helpers/documentextensions.cs:shop.helpers.documentextensions.countlinks import`,
        `CALLS method:csharp/renderers/html/linkrenderer.cs:shop.renderers.html.linkrenderer.render method:csharp/helpers/text/escaper.cs:shop.helpers.text.escaper.escape import`,
        `IMPLEMENTS class:${scala}/page.scala:page interface:${scala}/page.scala:fancy scope`,
        `IMPLEMENTS class:${scala}/page.scala:page interface:${scala}/page.scala:plain scope`,
        `CALLS method:${scala}/page.scala:page.show method:${scala}/page.scala:fancy.render member`,
        `CONSTRUCTS method:${scala}/text.scala:text.empty class:${scala}/text.scala:text scope`,
        `IMPLEMENTS class:${scala}/xml.scala:xml interface:${scala}/factory/loader.scala:loader import`,
        `CALLS method:${scala}/xml.scala:xml.load method:${scala}/factory/loader.scala:loader.loadstring member`,
        `CONSTRUCTS method:${scala}/factory/loader.scala:loader.loadstring class:${scala}/text.scala:text scope`,
        `CALLS ${test} method:${scala}/factory/loader.scala:loader.loadstring scope`,
        `CALLS ${test} method:${scala}/text.scala:text.empty scope`,
        `CALLS ${test} method:${scala}/text.scala:text.size member`,
      ].sort(),
    );
  });
});

describe.skipIf(!available("ruby") || !available("php"))("Ruby and PHP call resolution", () => {
  const open = freshGraphs(ownKuzu(), "code_ruby_php");

  it("resolves calls through modules, mixins, and namespaces", async () => {
    const g = open();
    await g.code.index(SCRIPTS);
    expect((await resolved(g)).filter((line) => line.startsWith("IMPORTS")).sort()).toEqual(
      [
        "IMPORTS file:php/src/shop/formatter/lineformatter.php file:php/src/shop/utils.php path",
        "IMPORTS file:php/tests/shop/lineformattertest.php file:php/src/shop/formatter/lineformatter.php path",
      ].sort(),
    );
    expect((await resolved(g)).filter((line) => !line.startsWith("IMPORTS")).sort()).toEqual(
      [
        "CALLS method:ruby/lib/shop.rb:shop.helpers.price method:ruby/lib/shop/tax.rb:shop.helpers.tax member",
        "CALLS method:ruby/lib/shop/cart.rb:shop.cart.total method:ruby/lib/shop.rb:shop.helpers.price member",
        "CALLS method:ruby/lib/shop/cart.rb:shop.cart.total method:ruby/lib/shop/cart.rb:shop.cart.empty? member",
        "CONSTRUCTS method:ruby/lib/shop/cart.rb:shop.order.run class:ruby/lib/shop/cart.rb:shop.cart scope",
        "EXTENDS class:ruby/lib/shop/cart.rb:shop.cart namespace:ruby/lib/shop.rb:shop.helpers scope",
        "CALLS method:php/src/shop/formatter/lineformatter.php:lineformatter.format " +
          "method:php/src/shop/formatter/rendertrait.php:rendertrait.render member",
        "CALLS method:php/src/shop/formatter/lineformatter.php:lineformatter.format " +
          "method:php/src/shop/utils.php:utils.substr import",
        "CALLS method:php/tests/shop/lineformattertest.php:lineformattertest.testformat " +
          "method:php/src/shop/formatter/lineformatter.php:lineformatter.format member",
        "CALLS method:php/tests/shop/lineformattertest.php:lineformattertest.testformat " +
          "method:php/src/shop/test/testcase.php:testcase.getrecord member",
        "CONSTRUCTS method:php/tests/shop/lineformattertest.php:lineformattertest.testformat " +
          "class:php/src/shop/formatter/lineformatter.php:lineformatter import",
        "EXTENDS class:php/tests/shop/lineformattertest.php:lineformattertest " +
          "class:php/src/shop/test/testcase.php:testcase scope",
        "IMPLEMENTS class:php/src/shop/formatter/lineformatter.php:lineformatter " +
          "interface:php/src/shop/formatter/renderable.php:renderable scope",
        "IMPLEMENTS class:php/src/shop/formatter/lineformatter.php:lineformatter " +
          "interface:php/src/shop/formatter/rendertrait.php:rendertrait scope",
      ].sort(),
    );
  });
});

describe.skipIf(!available("cpp") || !available("c"))("C++ call resolution", () => {
  const open = freshGraphs(ownKuzu(), "code_cpp");
  const roots = tempDir("sg-code-cpp-headers-");

  it("resolves calls through headers, macros, out-of-line members, and split namespaces", async () => {
    const g = open();
    const result = await g.code.index(CPP);
    expect(Object.fromEntries(result.files.map((f) => [f.path, f.language]))["store/api.h"]).toBe("cpp");
    const lines = await resolved(g);
    expect(lines.filter((line) => !line.startsWith("IMPORTS")).sort()).toEqual([
      "CALLS function:src/main.cc:run function:src/table.cc:store.tablename scope",
      "CALLS function:src/main.cc:run function:store/util.h:clamp scope",
      "CALLS function:src/main.cc:run method:src/table.cc:store.table.add member",
      "CALLS function:src/main.cc:run method:src/table.cc:store.table.count member",
      "CALLS method:src/table.cc:store.table.add method:src/table.cc:store.table.rep.weight member",
      "CALLS method:src/table.cc:store.table.count function:store/util.h:clamp scope",
    ]);
    expect(lines).toContain("IMPORTS file:src/main.cc file:store/api.h path");
  });

  it("reads a header as C++ only beside C++ sources", async () => {
    for (const name of ["c", "cpp"]) {
      mkdirSync(join(roots, name));
      writeFileSync(join(roots, name, "api.h"), "namespace api {\nclass Box {};\n}\n");
    }
    writeFileSync(join(roots, "c", "main.c"), "int main(void) { return 0; }\n");
    writeFileSync(join(roots, "cpp", "main.cc"), "int main() { return 0; }\n");
    const g = open();
    const result = await g.code.index([join(roots, "c"), join(roots, "cpp")]);
    const headers = result.files.filter((f) => f.path.endsWith(".h")).map((f) => [f.path, f.language]);
    expect(Object.fromEntries(headers)).toEqual({ "c/api.h": "c", "cpp/api.h": "cpp" });
  });

  it("skips a declaration whose name holds a control character, with a notice", async () => {
    const text = "void A\x01::f() {}\nvoid g() {}\n";
    const model = await parseFile({ root: 0, path: "a.cpp", source_id: "a.cpp", language: "cpp", text });
    expect(model.declarations.map((d) => d.qualified)).toEqual(["g"]);
    expect(model.notices.map((n) => [n.code, n.line])).toContainEqual(["invalid_name", 1]);
  });
});

describe.skipIf(!available("python") || !available("typescript"))("code call resolution in scope", () => {
  const open = freshGraphs(ownKuzu(), "code_scope");
  const dir = tempDir("sg-code-scope-");
  const copy = tempDir("sg-code-reresolve-");
  const inline = tempDir("sg-code-members-");
  const heritage = tempDir("sg-code-super-");
  const flow = tempDir("sg-code-flow-");
  const single = tempDir("sg-code-one-");
  const configs = tempDir("sg-code-configs-");
  const statics = tempDir("sg-code-static-");
  const selfcopy = tempDir("sg-code-self-copy-");

  it("resolves receivers through declared types, attributes, aliases, and call results", async () => {
    const g = open();
    await g.code.index(TYPES);
    const found = Object.fromEntries(
      (await relations(g))
        .filter((r) => r.properties.resolution === "member" || r.type === "EXTENDS" || r.type === "CONSTRUCTS")
        .map((r) => [`${r.type} ${r.from_entity} ${r.to_entity}`, r.properties.lines]),
    );
    expect(found).toEqual({
      "EXTENDS class:py/car.py:car class:py/engine.py:base": [6],
      "EXTENDS class:ts/app.ts:app class:ts/base.ts:base": [3],
      "CONSTRUCTS function:py/engine.py:make class:py/engine.py:engine": [20],
      "CONSTRUCTS method:py/car.py:car.__init__ class:py/engine.py:engine": [9, 10],
      "CONSTRUCTS function:py/car.py:run_all class:py/engine.py:engine": [31],
      "CONSTRUCTS function:py/car.py:restart class:py/engine.py:engine": [42],
      "CALLS method:py/car.py:car.drive method:py/engine.py:engine.start": [17, 18, 19],
      "CALLS method:py/car.py:car.drive method:py/engine.py:engine.stop": [20],
      "CALLS method:py/car.py:car.drive method:py/engine.py:base.ping": [21],
      "CALLS function:py/car.py:ignite method:py/engine.py:engine.start": [25],
      "CALLS function:py/car.py:run_all method:py/engine.py:engine.stop": [30, 34],
      "CALLS function:py/car.py:run_all method:py/engine.py:engine.start": [32, 37],
      "CONSTRUCTS method:ts/app.ts:app.create class:ts/app.ts:app": [6],
      "CONSTRUCTS function:ts/app.ts:use class:ts/app.ts:app": [24, 26, 31],
      "CONSTRUCTS function:ts/app.ts:use class:ts/app.ts:box": [27],
      "CONSTRUCTS function:ts/app.ts:use interface:ts/base.ts:thing": [37],
      "CALLS method:ts/app.ts:app.run method:ts/base.ts:engine.start": [9],
      "CALLS function:ts/app.ts:use method:ts/base.ts:base.request": [25, 26],
      "CALLS function:ts/app.ts:use method:ts/app.ts:box.get": [27],
      "CALLS function:ts/app.ts:use method:ts/app.ts:app.run": [28, 32],
      "CALLS function:ts/app.ts:use method:ts/base.ts:engine.start": [30, 35, 38],
      "CALLS function:ts/app.ts:use method:ts/base.ts:ctor.init": [36],
    });
  });

  it("narrows receivers by type checks and resolves conditional imports only when they agree", async () => {
    const g = open();
    await g.code.index(NARROW);
    const found = Object.fromEntries(
      (await relations(g))
        .filter(
          (r) =>
            (r.type === "CALLS" || r.type === "CONSTRUCTS") &&
            ["py/use.py", "ts/use.ts"].includes(r.from_entity.split(":")[1]!),
        )
        .map((r) => [`${r.type} ${r.from_entity} ${r.to_entity}`, r.properties.lines]),
    );
    expect(found).toEqual({
      "CALLS function:py/use.py:guarded method:py/shapes.py:square.side": [23, 27],
      "CALLS function:py/use.py:asserted method:py/shapes.py:shape.area": [31],
      "CALLS function:py/use.py:asserted method:py/shapes.py:square.area": [36],
      "CONSTRUCTS function:py/use.py:asserted class:py/shapes.py:shape": [34],
      "CALLS function:py/use.py:imported function:py/_pure.py:fast": [52],
      "CONSTRUCTS function:py/use.py:imported class:py/shapes.py:plain": [55],
      "CALLS function:py/use.py:imported function:py/shapes.py:helper": [55],
      "CALLS function:py/use.py:imported method:py/shapes.py:square.side": [56],
      "CONSTRUCTS function:py/use.py:looped class:py/shapes.py:shape": [63],
      "CALLS function:ts/use.ts:guarded method:ts/shapes.ts:square.side": [4, 10],
      "CALLS function:ts/use.ts:guarded method:ts/shapes.ts:shape.area": [6],
      "CALLS function:ts/use.ts:nested method:ts/shapes.ts:square.side": [17],
      "CALLS function:ts/use.ts:route function:ts/shapes.ts:match": [23],
      "CONSTRUCTS function:ts/use.ts:looped class:ts/shapes.ts:shape": [30],
    });
  });

  it("types callbacks, destructured names, and factory bases from their declarations", async () => {
    const g = open();
    await g.code.index(CALLBACKS);
    const found = Object.fromEntries(
      (await relations(g))
        .filter(
          (r) =>
            ["CALLS", "CONSTRUCTS", "EXTENDS"].includes(r.type) &&
            ["py/app.py", "ts/app.ts"].includes(r.from_entity.split(":")[1]!),
        )
        .map((r) => [`${r.type} ${r.from_entity} ${r.to_entity}`, r.properties.lines]),
    );
    expect(found).toEqual({
      "EXTENDS class:py/app.py:mixed class:py/core.py:base": [4],
      "CALLS class:py/app.py:mixed function:py/core.py:make_base": [4],
      "CALLS method:py/app.py:mixed.run method:py/core.py:base.ping": [6],
      "CALLS function:py/app.py:use method:py/core.py:app.get": [10],
      "CALLS function:py/app.py:use method:py/core.py:context.render": [10, 13, 16],
      "CALLS function:py/app.py:use function:py/core.py:pair": [12, 15],
      "CALLS function:py/app.py:use method:py/core.py:base.ping": [14],
      "CALLS function:py/app.py:extra function:py/core.py:either": [20],
      "CALLS function:py/app.py:extra function:py/core.py:register": [22],
      "EXTENDS class:ts/app.ts:stamp class:ts/core.ts:base": [7],
      "EXTENDS class:ts/app.ts:kept class:ts/core.ts:base": [9],
      "CALLS class:ts/app.ts:stamp function:ts/core.ts:stamped": [7],
      "CALLS class:ts/app.ts:kept function:ts/core.ts:plain": [9],
      "CALLS function:ts/app.ts:use function:ts/core.ts:on": [12],
      "CALLS function:ts/app.ts:use method:ts/core.ts:context.render": [12, 13, 14, 17, 20],
      "CALLS function:ts/app.ts:use function:ts/core.ts:generic": [15],
      "CONSTRUCTS function:ts/app.ts:use class:ts/core.ts:base": [15],
      "CALLS function:ts/app.ts:use function:ts/core.ts:parse": [16],
      "CALLS function:ts/app.ts:use method:ts/core.ts:base.ping": [18, 21, 23, 24],
      "CALLS function:ts/app.ts:use function:ts/core.ts:list": [19],
      "CALLS function:ts/app.ts:use method:ts/core.ts:stamped.stamp": [22],
      "CONSTRUCTS function:ts/app.ts:use class:ts/app.ts:stamp": [22, 24],
      "CONSTRUCTS function:ts/app.ts:use class:ts/app.ts:kept": [23],
      "CALLS function:ts/app.ts:extra function:ts/core.ts:res": [28],
      "CALLS function:ts/app.ts:extra function:ts/core.ts:pairs": [30],
    });
  });

  it.skipIf(!ONE_DEFINITION.every(([language]) => available(language)))(
    "resolves a top-level name across its root only when one file defines it",
    async () => {
      for (const [language, ext, definition, caller, edge] of ONE_DEFINITION) {
        const files = {
          "one/a": definition,
          "one/b": caller,
          "two/a": definition,
          "two/c": definition,
          "two/b": caller,
        };
        for (const [name, text] of Object.entries({ ...files, "app/b": caller })) {
          mkdirSync(join(single, language, name, ".."), { recursive: true });
          writeFileSync(join(single, language, `${name}.${ext}`), text);
        }
        const g = open();
        await g.code.index(["one", "two", "app"].map((root) => join(single, language, root)));
        expect(await resolved(g)).toEqual([`${edge} scope`]);
      }
    },
  );

  it.skipIf(!["go", "rust", "java", "ruby", "kotlin", "php", "cpp", "c_sharp"].every((l) => available(l)))(
    "resolves Go, Rust, Java, Ruby, Kotlin, PHP, C++, and C# calls with their project files",
    async () => {
      const g = open();
      await g.code.index(RESOLVE);
      const lines = await resolved(g);
      expect(LANGUAGES.filter((e) => !lines.includes(e.join(" ")))).toEqual([]);
      const keys = lines.map((line) => line.slice(0, line.lastIndexOf(" ")));
      expect(keys).not.toContain(
        "CALLS method:java/app/service.java:service.go method:java/app/widget.java:widget.tick",
      );
      expect(keys).not.toContain("CALLS function:rust/src/app.rs:main method:rust/src/widget.rs:widget.helper");
    },
  );

  it.skipIf(!available("lua"))("resolves package names, tsconfig paths, and Lua tables across files", async () => {
    const [lib, app] = [join(configs, "lib"), join(configs, "app")];
    mkdirSync(join(lib, "src"), { recursive: true });
    mkdirSync(join(app, "ui"), { recursive: true });
    writeFileSync(
      join(lib, "package.json"),
      '{"name": "@acme/web", "main": "dist/index.js", "source": "src/index.ts"}',
    );
    writeFileSync(join(lib, "src", "index.ts"), "export function render(): number {\n  return 1;\n}\n");
    writeFileSync(
      join(app, "tsconfig.json"),
      '{\n  // aliases\n  "compilerOptions": {"paths": {"@ui/*": ["ui/*"]},},\n}\n',
    );
    writeFileSync(join(app, "ui", "button.ts"), "export function press(): number {\n  return 2;\n}\n");
    writeFileSync(
      join(app, "view.ts"),
      'import { render } from "@acme/web";\nimport { press } from "@ui/button";\n\n' +
        "export const view = () => render() + press();\n",
    );
    writeFileSync(join(app, "util.lua"), LUA);
    writeFileSync(join(app, "main.lua"), 'local util = require("util")\n\nreturn util.helper() + util.size()\n');
    const g = open();
    await g.code.index([app, lib]);
    expect(await resolved(g)).toEqual(
      expect.arrayContaining([
        "CALLS function:app/view.ts:view function:lib/src/index.ts:render import",
        "CALLS function:app/view.ts:view function:app/ui/button.ts:press import",
        "CALLS function:app/util.lua:m.twice function:app/util.lua:m.helper scope",
        "CALLS file:app/main.lua function:app/util.lua:m.helper import",
        "CALLS file:app/main.lua function:app/util.lua:m:size import",
      ]),
    );
  });

  it("resolves a package root's imports of itself by name and directory imports to their index", async () => {
    const g = open();
    await g.code.index([join(SELF, "pkg"), join(SELF, "web")]);
    expect((await resolved(g)).sort()).toEqual([
      "CALLS function:pkg/main.py:go function:pkg/cli/app.py:helper import",
      "CALLS function:web/sub/use.ts:go function:web/core.ts:ok import",
      "CALLS function:web/sub/use.ts:go function:web/index.ts:hello import",
      "CALLS function:web/sub/use.ts:go function:web/sub/index.ts:local import",
      "CONSTRUCTS function:pkg/main.py:go class:pkg/cli/app.py:app import",
      "IMPORTS file:pkg/main.py file:pkg/__init__.py path",
      "IMPORTS file:pkg/main.py file:pkg/cli/app.py path",
      "IMPORTS file:web/sub/use.ts file:web/core.ts path",
      "IMPORTS file:web/sub/use.ts file:web/index.ts path",
      "IMPORTS file:web/sub/use.ts file:web/sub/index.ts path",
    ]);
  });

  it("resolves receivers through the types that variables, fields, and returns hold", async () => {
    const g = open();
    await g.code.index(RESOLVE);
    const calls = (await relations(g)).filter((r) => r.type === "CALLS");
    const byKey = new Map(calls.map((r) => [`${r.from_entity} ${r.to_entity}`, r.properties]));
    expect(FLOWS.filter((e) => byKey.get(e.join(" "))?.resolution !== "member")).toEqual([]);
    expect(byKey.get("function:py/flow/typed.py:process method:py/flow/typed.py:item.run")).toEqual({
      lines: [11, 14, 15],
      resolution: "member",
    });
  });

  it("skips a same-named sibling for a stdlib import and calls a bare decorator", async () => {
    const stdlib = tempDir("sg-code-stdlib-");
    const files: Record<string, string> = {
      "pk/__init__.py": "",
      "pk/json.py": "def dumps(x):\n    return x\n",
      "pk/imp.py": "def reload(x):\n    return x\n",
      "pk/helpers.py": "def dumps(x):\n    return x\n",
      "pk/a.py":
        "import json\nimport imp\nimport helpers\n\n\ndef only_stdlib():\n    return json.dumps({}), helpers.dumps(1)\n",
      "decorators.py": "def logged(f):\n    return f\n\n\ndef deco_arg(n):\n    return n\n",
      "tasks.py":
        "from decorators import logged, deco_arg\n\n\n@logged\ndef task():\n    return 1\n\n\n" +
        "@deco_arg(3)\ndef task2():\n    return 2\n",
    };
    mkdirSync(join(stdlib, "pk"), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(stdlib, name), text);
    const g = open();
    await g.code.index(stdlib);
    expect((await resolved(g)).sort()).toEqual([
      "CALLS file:tasks.py function:decorators.py:deco_arg import",
      "CALLS file:tasks.py function:decorators.py:logged import",
      "CALLS function:pk/a.py:only_stdlib function:pk/helpers.py:dumps import",
      "IMPORTS file:pk/a.py file:pk/helpers.py path",
      "IMPORTS file:tasks.py file:decorators.py path",
    ]);
  });

  it("reaches a src layout package from tests under one module id", async () => {
    const root = tempDir("sg-code-src-layout-");
    const files: Record<string, string> = {
      "src/pkg/__init__.py": "from .core import helper\n",
      "src/pkg/core.py": "def helper(x):\n    return x\n",
      "src/pkg/api.py": "from pkg.core import helper\n\n\ndef run(x):\n    return helper(x)\n",
      "tests/test_core.py": "from pkg.core import helper\n\n\ndef test_helper():\n    helper(1)\n",
      "tests/test_pkg.py": "import pkg\n\n\ndef test_reexport():\n    pkg.helper(1)\n",
      "tests/test_mod.py": "import pkg.core\n\n\ndef test_module_attr():\n    pkg.core.helper(1)\n",
      "tests/test_api.py": "from pkg.api import run\n\n\ndef test_run():\n    run(1)\n",
      "tools/extra/__init__.py": "def f():\n    return 1\n",
      "tests/test_extra.py": "import extra\n\n\ndef test_f():\n    extra.f()\n",
      "src/pkg/plugins/__init__.py": "",
      "tests/test_plugins.py": "import plugins.web\n",
      "src/acme/api/__init__.py": "from .models import X\n",
      "src/acme/api/models.py": "X = 1\n",
      "src/beta/api/__init__.py": "from .models import Y\n",
      "src/beta/api/models.py": "Y = 1\n",
      "typings/requests/__init__.pyi": "def get(url: str) -> str: ...\n",
      "tests/test_http.py": "import requests\nfrom requests.auth import HTTPBasicAuth\n",
    };
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(root, name, ".."), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    const g = open();
    const result = await g.code.index(root);
    const reached = (await g.code.impact("function:src/pkg/core.py:helper")).reached.map((r) => r.entity.id);
    expect(reached.sort()).toEqual([
      "function:src/pkg/api.py:run",
      "function:tests/test_api.py:test_run",
      "function:tests/test_core.py:test_helper",
      "function:tests/test_mod.py:test_module_attr",
      "function:tests/test_pkg.py:test_reexport",
    ]);
    const modules = (await g.entities.list({ limit: 500 })).items.filter((e) => e.type === "Module").map((e) => e.id);
    expect(modules.sort()).toEqual([
      "module:python:extra",
      "module:python:pkg",
      "module:python:pkg.api",
      "module:python:pkg.core",
      "module:python:plugins.web",
      "module:python:requests",
      "module:python:requests.auth",
      "module:python:src/acme/api/models",
      "module:python:src/beta/api/models",
    ]);
    expect(result.notices.map((n) => [n.path, n.line, n.code])).toEqual([
      ["tests/test_extra.py", 1, "unresolved_import"],
    ]);
  });

  it("keeps the plain id and the calls on an overload implementation", async () => {
    const root = tempDir("sg-code-overloads-");
    writeFileSync(
      join(root, "m.py"),
      "from typing import overload\n\n\nclass C:\n    @overload\n    def m(self, x: int) -> int: ...\n" +
        "    @overload\n    def m(self, x: str) -> str: ...\n    def m(self, x):\n        return x\n\n\n" +
        "def use():\n    return C().m(1)\n\n\n@overload\ndef f(x: int) -> int: ...\n@overload\ndef f(x: str) -> str: ...\n" +
        "def f(x):\n    return x\n\n\ndef call():\n    return f(1)\n",
    );
    writeFileSync(join(root, "b.py"), "from m import f\n\n\ndef far():\n    return f(1)\n");
    const g = open();
    await g.code.index(root);
    expect((await g.entities.get("method:m.py:c.m"))?.properties.signature).toBe("def m(self, x):");
    const reached = (await g.code.impact("method:m.py:c.m")).reached.map((r) => r.entity.id);
    expect(reached).toEqual(["function:m.py:use"]);
    const callers = (await g.code.impact("function:m.py:f")).reached.map((r) => r.entity.id);
    expect(callers.sort()).toEqual(["function:b.py:far", "function:m.py:call"]);
  });

  it("indexes star import cycles and a field set from its own method", async () => {
    const cycles = tempDir("sg-code-cycles-");
    const files = {
      "app.py": "from pkg import helper\n\n\ndef run():\n    return helper()\n",
      "client.py":
        "class Client:\n    def __init__(self):\n        self.token = self.token()\n\n" +
        "    def login(self):\n        return self.token()\n",
      "pkg/__init__.py": "from .api import *\nfrom .util import *\n",
      "pkg/api.py": "from . import helper, util\n\n\ndef get():\n    return helper(), util.helper()\n",
      "pkg/util.py": "def helper():\n    return 1\n",
      "a.ts": 'export * from "./b";\nexport function one() {}\n',
      "b.ts": 'export * from "./a";\nexport function two() {}\n',
      "c.ts": 'import { missing, one } from "./b";\nexport function use() {\n  missing();\n  one();\n}\n',
    };
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cycles, name)), { recursive: true });
      writeFileSync(join(cycles, name), text);
    }
    const g = open();
    await g.code.index(cycles);
    expect((await resolved(g)).filter((edge) => edge.startsWith("CALLS")).sort()).toEqual([
      "CALLS function:app.py:run function:pkg/util.py:helper import",
      "CALLS function:c.ts:use function:a.ts:one import",
      "CALLS function:pkg/api.py:get function:pkg/util.py:helper import",
    ]);
  });

  it("keeps a call on a variable whose bindings disagree as a call site", async () => {
    writeFileSync(join(flow, "m.py"), AMBIGUOUS);
    const g = open();
    await g.code.index(flow);
    const calls = (await relations(g)).filter((r) => r.type === "CALLS");
    expect(calls.map((r) => [r.from_entity, r.to_entity, r.properties.resolution])).toEqual([
      ["function:m.py:alias", "function:m.py:pick", "scope"],
    ]);
  });

  it("resolves a static member access to the static definition, not a subclass instance", async () => {
    writeFileSync(join(statics, "m.ts"), STATIC_MEMBER);
    const g = open();
    await g.code.index(statics);
    expect((await resolved(g)).sort()).toEqual([
      "CALLS function:m.ts:use method:m.ts:base.run scope",
      "EXTENDS class:m.ts:worker class:m.ts:base scope",
      "REFERENCES function:m.ts:use method:m.ts:base.run scope",
    ]);
  });

  it("preserves a variable's known binding across a self-copy", async () => {
    writeFileSync(join(selfcopy, "m.ts"), SELF_COPY);
    const g = open();
    await g.code.index(selfcopy);
    expect((await resolved(g)).sort()).toEqual([
      "CALLS function:m.ts:use function:m.ts:helper scope",
      "REFERENCES function:m.ts:use function:m.ts:helper scope",
    ]);
  });

  it("follows a re-exported default from a default import", async () => {
    const defaults = tempDir("sg-code-default-");
    const files = {
      "Button.ts": "export default function Button() {}\nexport class Panel {}\n",
      "index.ts": 'export { default } from "./Button";\n',
      "star.ts": 'export * from "./Button";\n',
      "named.ts": 'export { Panel as default } from "./Button";\n',
      "local.ts": "function make() {}\nexport { make as default };\n",
      "use.ts":
        'import Button from "./index";\nimport Panel from "./named";\nimport make from "./local";\n' +
        'import Missing from "./star";\n' +
        "export function use() {\n  Button();\n  make();\n  Missing();\n  return new Panel();\n}\n",
      "enc.py": "def default(value):\n    return value\n",
      "use.py": "from enc import default\n\n\ndef dump():\n    return default(1)\n",
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(defaults, name), text);
    const g = open();
    await g.code.index(defaults);
    expect((await resolved(g)).filter((edge) => edge.startsWith("C")).sort()).toEqual([
      "CALLS function:use.py:dump function:enc.py:default import",
      "CALLS function:use.ts:use function:button.ts:button import",
      "CALLS function:use.ts:use function:local.ts:make import",
      "CONSTRUCTS function:use.ts:use class:button.ts:panel import",
    ]);
  });

  it("follows calls through a namespace re-export and reaches their callers in impact", async () => {
    const barrels = tempDir("sg-code-namespace-");
    const files = {
      "mod.ts": "export function helper(): number {\n  return 1;\n}\n",
      "barrel.ts": "export * as ns from './mod';\n",
      "main.ts": "import * as bar from './barrel';\nexport function entry(): number {\n  return bar.ns.helper();\n}\n",
      "named.js": "import { ns } from './barrel';\nexport function pick() {\n  return ns.helper();\n}\n",
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(barrels, name), text);
    const g = open();
    await g.code.index(barrels);
    expect((await resolved(g)).filter((edge) => edge.startsWith("C") || edge.startsWith("R")).sort()).toEqual([
      "CALLS function:main.ts:entry function:mod.ts:helper import",
      "CALLS function:named.js:pick function:mod.ts:helper import",
      "REEXPORTS file:barrel.ts file:mod.ts path",
    ]);
    const reached = (await g.code.impact("function:mod.ts:helper")).reached.map((hit) => hit.entity.id);
    expect(reached.sort()).toEqual(["function:main.ts:entry", "function:named.js:pick"]);
    const changed = (await g.code.changeImpact({ "mod.ts": [[1, 1]] })).reached.map((hit) => hit.entity.id);
    expect(changed.sort()).toEqual(["function:main.ts:entry", "function:named.js:pick"]);
  });

  it("links the callers of CommonJS exports and JSX elements", async () => {
    const root = tempDir("sg-code-commonjs-");
    const files = {
      "lib.js":
        "exports.load = function () {\n  return 1;\n};\nmodule.exports.save = () => 2;\n" +
        "module.exports = { bar: () => 3, size: 4 };\nother.skip = () => 5;\n",
      "use.js":
        "const m = require('./lib');\nconst { bar } = require('./lib');\n" +
        "function main() {\n  return m.load() + m.save() + bar();\n}\n",
      "widget.tsx": "export function Widget() {\n  return <b />;\n}\n",
      "app.jsx": "import { Widget } from './widget';\nexport function App() {\n  return <div><Widget /></div>;\n}\n",
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
    const g = open();
    await g.code.index(root);
    expect((await resolved(g)).filter((edge) => edge.startsWith("CALLS")).sort()).toEqual([
      "CALLS function:app.jsx:app function:widget.tsx:widget import",
      "CALLS function:use.js:main function:lib.js:bar import",
      "CALLS function:use.js:main function:lib.js:load import",
      "CALLS function:use.js:main function:lib.js:save import",
    ]);
    const rows = await relations(g);
    const sites = rows.filter((r) => r.type === "CALL_SITE").map((r) => r.to_entity);
    expect(sites.filter((id) => id === "callsite:widget.tsx:b" || id === "callsite:app.jsx:div")).toEqual([]);
    expect(rows.filter((r) => r.type === "CONTAINS" && r.to_entity.endsWith(":skip"))).toEqual([]);
    const reached = (await g.code.impact("function:widget.tsx:widget")).reached.map((hit) => hit.entity.id);
    expect(reached).toEqual(["function:app.jsx:app"]);
  });

  it("binds no local name for a CommonJS export and links JSX members in any case", async () => {
    const root = tempDir("sg-code-commonjs-scope-");
    const files = {
      "inner.js": "exports.load = () => 1;\nexports.again = () => 2;\n",
      "lib.js":
        "const { load, again } = require('./inner');\nexports.load = () => load();\n" +
        "exports.again = function again() {\n  return again();\n};\n" +
        "module.exports = exports = { 'quoted': function* () { yield load(); }, plain: () => 1 };\n" +
        "exports.twice = () => 1;\nexports.twice = () => 2;\nfunction local() {\n  return plain();\n}\n" +
        "function twice() {}\n",
      "use.js": "const m = require('./lib');\nfunction main() {\n  return m.load() + m.quoted() + m.twice();\n}\n",
      "ui.tsx": "export function button() {\n  return <b />;\n}\nexport class Form {\n  submit() {}\n}\n",
      "app.tsx":
        "import * as UI from './ui';\nimport { button, Form } from './ui';\n" +
        "export function App() {\n  const form = <Form />;\n  form.submit();\n  return <UI.button />;\n}\n" +
        "export function Plain() {\n  return <button />;\n}\n",
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
    const g = open();
    await g.code.index(root);
    expect((await resolved(g)).filter((edge) => /^(CALLS|CONSTRUCTS) /.test(edge)).sort()).toEqual([
      "CALLS function:app.tsx:app function:ui.tsx:button import",
      "CALLS function:lib.js:load function:inner.js:load import",
      "CALLS function:lib.js:quoted function:inner.js:load import",
      "CALLS function:use.js:main function:lib.js:load import",
      "CALLS function:use.js:main function:lib.js:quoted import",
      "CONSTRUCTS function:app.tsx:app class:ui.tsx:form import",
    ]);
    const twice = (await g.entities.get("function:lib.js:twice"))?.properties.signature;
    expect(twice).toBe("function twice() {}");
  });

  it("follows class bases for super calls and never the interfaces a class implements", async () => {
    writeFileSync(join(heritage, "store.ts"), HERITAGE);
    const g = open();
    await g.code.index(heritage);
    const rows = await relations(g);
    const resolved = rows
      .filter((r) => "resolution" in r.properties)
      .map((r) => [r.type, r.from_entity, r.to_entity, r.properties.resolution].join(" "));
    expect(resolved.sort()).toEqual([
      "CALLS method:store.ts:disk.open method:store.ts:base.open member",
      "EXTENDS class:store.ts:disk class:store.ts:base scope",
      "IMPLEMENTS class:store.ts:disk interface:store.ts:store scope",
      "IMPLEMENTS class:store.ts:memory interface:store.ts:store scope",
    ]);
    const sites = rows.filter((r) => r.type === "CALL_SITE").map((r) => `${r.from_entity} ${r.to_entity}`);
    expect(sites.sort()).toEqual([
      "method:store.ts:disk.close callsite:store.ts:super.close",
      "method:store.ts:disk.open callsite:store.ts:super.open",
      "method:store.ts:memory.constructor callsite:store.ts:super",
    ]);
  });

  it("resolves member calls and bases through the types their receivers name", async () => {
    const g = open();
    await g.code.index(RESOLVE);
    const byKey = new Map((await relations(g)).map((r) => [`${r.type} ${r.from_entity} ${r.to_entity}`, r.properties]));
    expect(MEMBERS.filter((e) => byKey.get(e.slice(0, 3).join(" "))?.resolution !== e[3])).toEqual([]);
    expect(byKey.get("IMPLEMENTS class:ts/app.ts:service interface:ts/app.ts:runner")).toEqual({
      lines: [9],
      resolution: "scope",
    });
  });

  it.skipIf(!available("java"))("resolves implicit members and super calls through the enclosing class", async () => {
    writeFileSync(join(inline, "Box.java"), JAVA);
    writeFileSync(join(inline, "sup.ts"), SUPER);
    const g = open();
    await g.code.index(inline);
    const resolved = (await relations(g))
      .filter((r) => "resolution" in r.properties)
      .map((r) => [r.type, r.from_entity, r.to_entity, r.properties.resolution].join(" "));
    expect(resolved.sort()).toEqual([
      "CALLS method:box.java:box.a method:box.java:base.ping member",
      "CALLS method:box.java:box.a method:box.java:box.b member",
      "CALLS method:sup.ts:b.hi method:sup.ts:a.hi member",
      "CALLS method:sup.ts:b.hi method:sup.ts:b.hi member",
      "CONSTRUCTS method:sup.ts:b.constructor class:sup.ts:a member",
      "EXTENDS class:box.java:box class:box.java:base scope",
      "EXTENDS class:sup.ts:b class:sup.ts:a scope",
    ]);
  });

  it("links a wrapped callee or receiver as the plain call does", async () => {
    const g = open();
    await g.code.index(WRAPPED);
    const linked: Record<string, string[]> = {};
    for (const edge of (await resolved(g)).sort()) {
      const [, caller, target] = edge.split(" ").map((id) => id.split(":").at(-1)!);
      linked[target!] = [...(linked[target!] ?? []), caller!].sort();
    }
    expect(linked).toEqual({
      "k.m": "angle as bang bound built chain either held loose paren satisfies twice typed".split(" "),
      "k.make": ["chain"],
      "dep.go": ["deep", "k.own"],
      "other.m": ["swapped"],
      "box.m": ["boxed", "boxedangle", "boxedlist", "boxedmap", "boxedornull"],
      make: ["bound", "held"],
      free: ["f1", "f2", "f3", "f4"],
      k: ["built", "ctor", "make"],
      run: ["go"],
    });
    const unused = (await g.code.unused()).unused.map((found) => found.entity.id);
    expect(unused).not.toContain("function:w.ts:free");
    expect(unused).not.toContain("method:w.ts:k.m");
  });

  it("keeps calls on a local name that hides a function as call sites", async () => {
    const shadowed = tempDir("sg-code-shadowed-");
    for (const [name, text] of Object.entries(SHADOWED)) writeFileSync(join(shadowed, name), text);
    const g = open();
    await g.code.index(shadowed);
    expect((await resolved(g)).sort()).toEqual([
      "CALLS function:a.py:in_lambda function:a.py:load scope",
      "CALLS function:a.py:used function:a.py:load scope",
      "CALLS function:b.ts:caught function:b.ts:save scope",
      "CALLS function:b.ts:used function:b.ts:save scope",
      "CALLS function:c.go:assigned method:c.go:worker.run member",
      "CALLS function:c.go:used function:c.go:load scope",
      "CALLS function:d.rs:used function:d.rs:load scope",
    ]);
    for (const rebound of ["if router := make():", "if [(router := r) for r in made]:"]) {
      const text = `router = APIRouter(prefix="/a")\n${rebound}\n    @router.get("/b")\n    def b(): ...\n`;
      const model = await parseFile({ root: 0, path: "r.py", source_id: "r.py", language: "python", text });
      expect(model.routes.map((r) => r.path)).toEqual(["/b"]);
    }
  });

  it("re-resolves callers when a callee changes and retires their edges when it is deleted", async () => {
    const root = join(copy, "proj");
    cpSync(join(RESOLVE, "py", "basic"), root, { recursive: true });
    const g = open();
    await g.code.index(root);
    const call = "CALLS function:main.py:main function:a.py:helper";
    const keys = async () => (await relations(g)).map((r) => `${r.type} ${r.from_entity} ${r.to_entity}`);
    expect(await keys()).toContain(call);
    const a = join(root, "a.py");
    writeFileSync(a, readFileSync(a, "utf-8").replace("def helper", "def adjust"));
    let result = await g.code.index(root);
    const changed = () => result.files.filter((f) => f.status !== "unchanged").map((f) => [f.path, f.status]);
    expect(changed()).toEqual([
      ["a.py", "updated"],
      ["main.py", "updated"],
    ]);
    expect(result.files.find((f) => f.path === "main.py")!.source_diff!.retired).toHaveLength(1);
    expect(await keys()).not.toContain(call);
    rmSync(a);
    result = await g.code.index(root);
    expect(changed()).toEqual([
      ["a.py", "removed"],
      ["main.py", "updated"],
    ]);
    const into = (await relations(g)).filter((r) => /^(file|class|function):a\.py/.test(r.to_entity));
    expect(into).toEqual([]);
    const again = await g.code.index(root);
    expect([...new Set(again.files.map((f) => f.status))]).toEqual(["unchanged"]);
  });

  it("resolves calls and imports across files through what each file imports", async () => {
    const g = open();
    const result = await g.code.index(RESOLVE);
    expect(result.warnings.filter((w) => w.code === "placeholder_created")).toEqual([]);
    expect((await g.entities.get("function:js/math.js:add"))?.placeholder).toBe(false);
    const rows = await relations(g);
    const byKey = new Map(rows.map((r) => [`${r.type} ${r.from_entity} ${r.to_entity}`, r.properties]));
    expect(RESOLVED.map((e) => e.join(" ")).filter((k) => !byKey.has(k))).toEqual([]);
    const refused = rows.filter(
      (r) => (r.type === "CALLS" || r.type === "CONSTRUCTS") && REFUSED.includes(r.from_entity),
    );
    expect(refused).toEqual([]);
    expect(byKey.get("CALLS function:py/basic/main.py:main function:py/basic/a.py:helper")).toEqual({
      lines: [7],
      resolution: "import",
    });
    expect(byKey.get("IMPORTS file:js/main.js file:js/math.js")).toEqual({ lines: [1, 2], resolution: "path" });
    const how = new Set(rows.filter((r) => "resolution" in r.properties).map((r) => r.properties.resolution));
    expect([...how].sort()).toEqual(["import", "member", "path", "scope"]);
    const sites = new Set(rows.filter((r) => r.type === "CALL_SITE").map((r) => r.to_entity));
    expect([sites.has("callsite:py/basic/a.py:helper"), sites.has("callsite:py/basic/main.py:thing.run")]).toEqual([
      true,
      true,
    ]);
  });

  it("prefers nested names and keeps variable and receiver calls as call sites", async () => {
    writeFileSync(join(dir, "m.py"), NESTED);
    writeFileSync(join(dir, "web.ts"), TYPED);
    const g = open();
    await g.code.index(dir);
    const rows = await relations(g);
    const resolved = rows
      .filter((r) => "resolution" in r.properties)
      .map((r) => [r.type, r.from_entity, r.to_entity, r.properties.resolution]);
    expect(resolved.sort()).toEqual([
      ["CALLS", "function:m.py:outer", "function:m.py:outer.helper", "scope"],
      ["CALLS", "function:web.ts:make", "function:web.ts:make.inner", "scope"],
      ["CALLS", "function:web.ts:make.inner", "function:web.ts:helper", "scope"],
      ["CONSTRUCTS", "function:web.ts:make", "class:web.ts:box", "scope"],
    ]);
    const sites = rows.filter((r) => r.type === "CALL_SITE" && r.from_entity === "function:m.py:run");
    expect(sites.map((r) => r.to_entity).sort()).toEqual(["callsite:m.py:helper", "callsite:m.py:service.save"]);
  });
});
