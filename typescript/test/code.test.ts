import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { available } from "../src/code/parse.js";
import type { Relation, SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec, tempDir } from "./helpers.js";

const FIXTURE = fileURLToPath(new URL("../../tests/fixtures/code", import.meta.url));
const EXPECTED = [
  "class:app/main.py:service.config",
  "method:app/main.py:service.run",
  "function:app/models.py:format_name",
  "interface:web/index.ts:greeter",
  "method:web/index.ts:console.greet",
  "function:web/index.ts:shout",
  "function:web/view.tsx:render",
  "class:web/util.js:loader",
  "method:web/util.js:loader.read",
  "function:web/util.js:load",
];
const BY_LANGUAGE: Record<string, string[]> = {
  java: [
    "class:java/sample.java:sample",
    "method:java/sample.java:sample.run",
    "interface:java/sample.java:sample.inner",
  ],
  go: ["struct:go/sample.go:store", "interface:go/sample.go:reader", "method:go/sample.go:store.read"],
  rust: ["namespace:rust/lib.rs:store", "method:rust/lib.rs:store.store.new", "interface:rust/lib.rs:named"],
  c: ["function:c/sample.c:add", "struct:c/sample.h:point"],
  cpp: ["class:cpp/sample.cpp:shapes.circle", "method:cpp/sample.cpp:shapes.circle.scale"],
  c_sharp: ["namespace:csharp/sample.cs:fixture", "method:csharp/sample.cs:fixture.sample.greet"],
  kotlin: ["interface:kotlin/sample.kt:greeter", "method:kotlin/sample.kt:string.shout"],
  ruby: ["namespace:ruby/sample.rb:fixture", "method:ruby/sample.rb:fixture.sample.build"],
  php: ["namespace:php/sample.php:fixture", "method:php/sample.php:sample.format"],
  bash: ["function:shell/run.sh:greet", "function:shell/run.sh:main"],
  lua: ["function:lua/sample.lua:m.greet", "function:lua/sample.lua:helper"],
  scala: ["class:scala/sample.scala:sample", "interface:scala/sample.scala:sample.named"],
  elixir: ["namespace:elixir/sample.ex:fixture.sample", "function:elixir/sample.ex:fixture.sample.private_greet"],
  solidity: ["class:solidity/sample.sol:sample", "method:solidity/sample.sol:sample.total"],
  julia: ["namespace:julia/sample.jl:fixture", "struct:julia/sample.jl:fixture.counter"],
};
const READY = ["python", "typescript", "tsx", "javascript", ...Object.keys(BY_LANGUAGE)].every(available);

/**
 * List the ids of every entity in a graph.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<Set<string>>): the entity ids.
 */
async function entityIds(g: SelfGraph): Promise<Set<string>> {
  const ids = new Set<string>();
  for await (const e of g.entities.iterate()) ids.add(e.id);
  return ids;
}

/**
 * List a graph's current relations.
 *
 * @param g (SelfGraph): the graph.
 * @param filters ({ type?: string; from_entity?: string; to_entity?: string }): the relations.iterate filters.
 * @return (Promise<Relation[]>): the relations.
 */
async function relations(
  g: SelfGraph,
  filters: { type?: string; from_entity?: string; to_entity?: string } = {},
): Promise<Relation[]> {
  const out: Relation[] = [];
  for await (const r of g.relations.iterate(filters)) out.push(r);
  return out;
}

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "code");
  const dir = tempDir(`sg-code-${spec.name}-`);

  it("reads and resolves Julia definitions, macros, and includes", async () => {
    const g = open();
    await g.code.index(FIXTURE);
    const ids = await entityIds(g);
    const declared = [
      "type:julia/sample.jl:fixture.shape",
      "function:julia/sample.jl:fixture.scale",
      "function:julia/sample.jl:fixture.base.length",
      "function:julia/sample.jl:fixture.@twice",
    ];
    expect(declared.filter((id) => !ids.has(id))).toEqual([]);
    const calls = new Set((await relations(g, { type: "CALL_SITE" })).map((r) => r.to_entity));
    expect(
      ["callsite:julia/sample.jl:base.@show", "callsite:julia/sample.jl:f"].filter((id) => !calls.has(id)),
    ).toEqual([]);
    expect(calls.has("callsite:julia/sample.jl:scale") || calls.has("callsite:julia/sample.jl:base.length")).toBe(
      false,
    );
    const modules = new Set((await relations(g, { type: "USES_MODULE" })).map((r) => r.to_entity));
    const used = ["module:julia:base.iterators", "module:julia:statistics", "module:julia:julia/helpers.jl"];
    expect(used.filter((id) => !modules.has(id))).toEqual([]);
    const imported = await relations(g, { from_entity: "file:julia/sample.jl", type: "IMPORTS" });
    expect(imported.map((r) => r.to_entity)).toEqual(["file:julia/helpers.jl"]);
    const main = await relations(g, { from_entity: "function:julia/sample.jl:fixture.main" });
    const edges = main
      .filter((r) => r.type === "CALLS" || r.type === "CONSTRUCTS")
      .map((r) => `${r.type} ${r.to_entity}`);
    expect(edges.sort()).toEqual([
      "CALLS function:julia/helpers.jl:shout",
      "CALLS function:julia/sample.jl:fixture.@twice",
      "CALLS function:julia/sample.jl:fixture.area",
      "CONSTRUCTS struct:julia/sample.jl:fixture.circle",
    ]);
  });

  it("reads Elixir defs, PHP members, and Ruby, Scala, and Shell imports", async () => {
    const g = open();
    await g.code.index(FIXTURE);
    const calls = new Set((await relations(g, { type: "CALL_SITE" })).map((r) => r.to_entity));
    const members = ["callsite:php/sample.php:$this.format", "callsite:php/sample.php:bar.name"];
    expect(members.filter((id) => !calls.has(id))).toEqual([]);
    expect(calls.has("callsite:elixir/sample.ex:defmodule") || calls.has("callsite:elixir/sample.ex:alias")).toBe(
      false,
    );
    const [greet] = await relations(g, { to_entity: "callsite:elixir/sample.ex:greet", type: "CALL_SITE" });
    expect(greet!.properties.lines).toEqual([7]);
    const modules = new Set((await relations(g, { type: "USES_MODULE" })).map((r) => r.to_entity));
    const used = [
      "module:ruby:ruby/helpers",
      "module:scala:scala.collection.mutable",
      "module:bash:shell/env.sh",
      "module:elixir:fixture.helpers",
    ];
    expect(used.filter((id) => !modules.has(id))).toEqual([]);
  });

  it("yields the declarations of Java, Go, Rust, C, C++, C#, and Kotlin", async () => {
    const g = open();
    const result = await g.code.index(FIXTURE);
    const ids = await entityIds(g);
    const missing = Object.entries(BY_LANGUAGE).map(([language, expected]) => [
      language,
      expected.filter((id) => !ids.has(id)),
    ]);
    expect(Object.fromEntries(missing)).toEqual(
      Object.fromEntries(Object.keys(BY_LANGUAGE).map((language) => [language, []])),
    );
    const languages = new Set(result.files.map((f) => f.language));
    expect(languages).toEqual(new Set(["python", "typescript", "tsx", "javascript", ...Object.keys(BY_LANGUAGE)]));
    const go = await g.entities.get("method:go/sample.go:store.read");
    expect([go?.name, go?.properties.signature]).toEqual(["Store.Read", "func (s *Store) Read() string {"]);
    const calls = new Set((await relations(g, { type: "CALL_SITE" })).map((r) => r.to_entity));
    const called = ["callsite:java/sample.java:names.size", "callsite:go/sample.go:store"];
    expect(called.filter((id) => !calls.has(id))).toEqual([]);
    const modules = new Set((await relations(g, { type: "USES_MODULE" })).map((r) => r.to_entity));
    const used = ["module:go:strings", "module:c_sharp:system.collections.generic", "module:c:c/sample.h"];
    expect(used.filter((id) => !modules.has(id))).toEqual([]);
  });

  it("parses Kotlin bodies on one line and keeps what follows", async () => {
    const root = tempDir("sg-code-kotlin-");
    writeFileSync(
      join(root, "Color.kt"),
      "enum class Color { RED, GREEN; fun hex() = 1 }\nfun interface Click { fun on(x: Int): Int }\n" +
        "class After { companion object { const val X = 1 } }\n",
    );
    const g = open();
    const result = await g.code.index(root);
    expect(result.notices).toEqual([]);
    const ids = await entityIds(g);
    const expected = [
      "class:color.kt:color",
      "method:color.kt:color.hex",
      "interface:color.kt:click",
      "method:color.kt:click.on",
      "class:color.kt:after",
    ];
    expect(expected.filter((id) => !ids.has(id))).toEqual([]);
  });

  it("still parses valid Kotlin with empty lambdas and comments in braces", async () => {
    const root = tempDir("sg-code-kotlin-lambda-");
    writeFileSync(
      join(root, "Button.kt"),
      "class Button(val onClick: (Int) -> Unit = { _ -> }) {\n    fun press() = onClick(1)\n}\n",
    );
    writeFileSync(
      join(root, "Noop.kt"),
      "class A : B { override fun f() { /* no-op */ } }\nobject Noop : L { val cb = { _: Int -> } }\n" +
        "class After { fun x() = 2 }\n",
    );
    const g = open();
    expect((await g.code.index(root)).notices).toEqual([]);
    const ids = await entityIds(g);
    const expected = [
      "class:button.kt:button",
      "method:button.kt:button.press",
      "method:noop.kt:a.f",
      "class:noop.kt:noop",
      "method:noop.kt:after.x",
    ];
    expect(expected.filter((id) => !ids.has(id))).toEqual([]);
  });

  it("yields the declarations of Python, TypeScript, TSX, and JavaScript", async () => {
    const g = open();
    const result = await g.code.index(FIXTURE);
    const ids = await entityIds(g);
    expect(EXPECTED.filter((id) => !ids.has(id))).toEqual([]);
    expect(new Set(result.files.map((f) => f.status))).toEqual(new Set(["added"]));
    const run = await g.entities.get("method:app/main.py:service.run");
    expect([run?.type, run?.name, run?.aliases]).toEqual(["Method", "Service.run", ["run"]]);
    expect(run?.properties).toMatchObject({ line: 9, signature: "def run(self, user: User) -> str:" });
    const again = await g.code.index(FIXTURE);
    expect(new Set(again.files.map((f) => f.status))).toEqual(new Set(["unchanged"]));
    expect(again.files.every((f) => f.source_diff === null)).toBe(true);
  });

  it("derives the same ids in two namespaces", async () => {
    const [first, second] = [open(), open()];
    await first.code.index(FIXTURE);
    await second.code.index(FIXTURE);
    expect(await entityIds(first)).toEqual(await entityIds(second));
    const ids = async (g: SelfGraph) => new Set((await relations(g)).map((r) => r.id));
    expect(await ids(first)).toEqual(await ids(second));
  });

  it("quotes the lines its evidence cites", async () => {
    const g = open();
    await g.code.index(FIXTURE);
    for (const [path, target] of [
      ["app/main.py", "function:app/main.py:service.run.helper"],
      ["app/unicode.py", "function:app/unicode.py:after"],
      ["web/index.ts", "function:web/index.ts:start"],
    ] as const) {
      const text = Array.from(readFileSync(join(FIXTURE, path), "utf8"));
      const entity = await g.entities.get(target);
      const [rel] = await relations(g, { to_entity: target, type: "CONTAINS" });
      const [ev] = (await g.relations.evidence(rel!.id)).items.filter((e) => e.quote);
      expect(ev!.source_id).toBe(path);
      expect(text.slice(ev!.start_offset!, ev!.end_offset!).join("")).toBe(ev!.quote);
      const line = text.slice(0, ev!.start_offset!).filter((ch) => ch === "\n").length + 1;
      expect([line, rel!.properties.line]).toEqual([entity!.properties.line, entity!.properties.line]);
    }
    const [call] = await relations(g, { to_entity: "callsite:app/unicode.py:café", type: "CALL_SITE" });
    expect([call!.from_entity, call!.properties.lines]).toEqual(["function:app/unicode.py:after", [7]]);
  });

  it("names a chained call without the arguments and comments of the inner calls", async () => {
    const files = {
      "web.js":
        'fetch("/users", /* all */ { cache: "no-store" }).then((r) => r.json())\n' +
        "fetch(url) // why\n  .then(done).catch(log)\nplain.go(1)\n",
      "A.java": "class A { void f() { a.b(1)/* c */.c(2).d(); new B(3).e(); } }",
      "a.rb": "user.name.upcase\nitems.map { |x| x + 1 }.join(',')\n",
    };
    const ids = [
      "callsite:a.java:a.b",
      "callsite:a.java:a.b().c",
      "callsite:a.java:a.b().c().d",
      "callsite:a.java:b",
      "callsite:a.java:new-b().e",
      "callsite:a.rb:items.map",
      "callsite:a.rb:items.map().join",
      "callsite:a.rb:user.name",
      "callsite:a.rb:user.name.upcase",
      "callsite:web.js:fetch",
      "callsite:web.js:fetch().then",
      "callsite:web.js:fetch().then#2",
      "callsite:web.js:fetch().then().catch",
      "callsite:web.js:plain.go",
      "callsite:web.js:r.json",
    ];
    const root = tempDir("code-chains-");
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
    const g = open();
    const sites = async () =>
      new Map((await g.entities.list({ type: "CallSite", limit: 50 })).items.map((e) => [e.id, e.name]));
    await g.code.index(root);
    const first = await sites();
    expect([...first.keys()].sort()).toEqual([...ids].sort());
    expect(first.get("callsite:web.js:fetch().then#2")).toBe("fetch().then");
    writeFileSync(join(root, "web.js"), files["web.js"].replace("no-store", "reload").replace("all", "some"));
    await g.code.index(root);
    expect([...(await sites()).keys()].sort()).toEqual([...ids].sort());
  });

  it("moves no chained call to another id when an argument or comment is edited", async () => {
    const root = tempDir("code-chain-edit-");
    const g = open();
    for (const [js, ruby, lines] of [
      ["fetch(1).then(a);\nfetch(2).then(b);\n", "user.name.upcase\nuser.name.upcase\n", [1, 2]],
      ["fetch(1).then(a);\nfetch(1).then(b);\n", "user. # who\n  name.upcase\nuser.name.upcase\n", [1, 3]],
    ] as const) {
      writeFileSync(join(root, "a.js"), js);
      writeFileSync(join(root, "a.rb"), ruby);
      await g.code.index(root);
      const sites = await relations(g, { type: "CALL_SITE" });
      expect(Object.fromEntries(sites.map((r) => [r.to_entity, r.properties.lines]))).toEqual({
        "callsite:a.js:fetch": [1, 2],
        "callsite:a.js:fetch().then": [1],
        "callsite:a.js:fetch().then#2": [2],
        "callsite:a.rb:user.name": lines,
        "callsite:a.rb:user.name.upcase": lines,
      });
    }
  });

  it("skips or notices bad files with reasons", async () => {
    const g = open();
    const result = await g.code.index(FIXTURE);
    expect(Object.fromEntries(result.skipped.map((s) => [s.path, s.reason]))).toEqual({
      "README.md": "unsupported",
      "data/blob.c": "binary",
      "data/latin1.py": "not_utf8",
      "swift/Sample.swift": "no_grammar",
      "web/app.min.js": "generated",
    });
    expect(result.notices.map((n) => [n.path, n.line, n.code])).toEqual([["broken/bad.py", 5, "syntax_error"]]);
    const ids = await entityIds(g);
    const good = ["function:broken/bad.py:ok", "function:broken/bad.py:broken", "function:c/sample.c:add"];
    expect(good.every((id) => ids.has(id))).toBe(true);
    expect([result.files.some((f) => f.path === "app/keep.tmp.py"), result.ignored]).toEqual([true, 4]);
  });

  it("enforces its bounds before any write", async () => {
    const g = open();
    for (const [limits, message] of [
      [{ files: 3 }, "exceeds 3 source files"],
      [{ entities: 10 }, "exceeds 10 entities"],
      [{ relations: 10 }, "exceeds 10 relations"],
    ] as const) {
      await expect(g.code.index(FIXTURE, { limits })).rejects.toThrow(message);
    }
    expect((await entityIds(g)).size).toBe(0);
  });

  it("joins several roots into one graph with prefixed paths", async () => {
    const [first, second] = [join(dir, "a", "app"), join(dir, "b", "tools")];
    for (const [root, name] of [
      [first, "main"],
      [second, "cli"],
    ] as const) {
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, `${name}.py`), `def ${name}():\n    return 1\n`);
    }
    const g = open();
    const result = await g.code.index([first, second]);
    expect(result.roots).toEqual([realpathSync(first), realpathSync(second)]);
    expect(result.files.map((f) => f.path)).toEqual(["app/main.py", "tools/cli.py"]);
    const ids = await entityIds(g);
    expect(ids.has("function:app/main.py:main") && ids.has("function:tools/cli.py:cli")).toBe(true);
    await expect(g.code.index(first, { languages: ["pyton"] })).rejects.toThrow(
      "unknown language 'pyton'; did you mean 'python'",
    );
    await expect(g.code.index(first, { languages: ["cobol"] })).rejects.toThrow(
      /unknown language 'cobol' \(valid languages: typescript, tsx, .*kotlin/,
    );
    await expect(g.code.index(first, { languages: "python" as never })).rejects.toThrow(
      "languages must be a list of strings, got str",
    );
  });

  it("walks the code graph with neighbors and find_path", async () => {
    const g = open();
    await g.code.index(FIXTURE);
    const near = await g.neighbors("file:app/main.py", { direction: "out", depth: 2 });
    const reached = new Set(near.neighbors.map((n) => n.entity.id));
    for (const id of ["class:app/main.py:service", "method:app/main.py:service.run", "module:python:os"]) {
      expect(reached.has(id), id).toBe(true);
    }
    const path = await g.findPath("file:app/main.py", "callsite:app/main.py:user.greet", { direction: "out" });
    expect(path.found).toBe(true);
    expect(path.steps.map((step) => step.relation.type)).toEqual(["CONTAINS", "CONTAINS", "CALL_SITE"]);
    const modules = await g.neighbors("file:web/index.ts", { direction: "out", types: ["USES_MODULE"] });
    expect(new Set(modules.neighbors.map((n) => n.entity.id))).toEqual(
      new Set(["module:javascript:web/view", "module:javascript:node:path"]),
    );
  });
}

if (READY) {
  await forEachStore("code", suite);
} else {
  it.skip("code indexing needs web-tree-sitter and the grammar packages", () => undefined);
}
