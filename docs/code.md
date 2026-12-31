# Code

`graph.code.index` puts a codebase in the graph: files, declarations, imports, calls,
and HTTP endpoints. Every fact quotes the lines it came from, so an answer can cite a
file and a line. Read it with `retrieve`, `neighbors`, and `find_path`, and follow calls
with [`graph.code.impact`](#impact).

Over MCP, with the [`write` tools](mcp.md#tool-profiles): `index_code`,
`code_impact`, `code_unused`, and `code_endpoints`. In a shell:
`selfgraph code index <folder>`, `code impact`, `code unused`, `code endpoints`, `code commits`.

The indexer parses source files without executing them. It never runs the
project, installs its dependencies, starts a language server, or runs a build.
Only an explicit remote URL root fetches a repository.

```bash
pip install "selfgraph[code]"
```

```python
from selfgraph import SelfGraph, KuzuStore

graph = SelfGraph(KuzuStore("code.kuzu"), namespace="myapp")
result = await graph.code.index("./myapp")
print([(f.path, f.status) for f in result.files])
near = await graph.neighbors("file:src/app.py", direction="out", depth=2)
```

```ts
import { KuzuStore, SelfGraph } from "@hydradb/selfgraph";

const graph = new SelfGraph(new KuzuStore("code.kuzu"), { namespace: "myapp" });
const result = await graph.code.index("./myapp", { languages: ["typescript"] });
```

`SyncSelfGraph` has the same `graph.code.index`. Give each codebase its own
namespace.

## Options

| Option | Default | Meaning |
|--------|---------|---------|
| `roots` | | One directory, or up to eight that form one graph. With several, each path starts with its root's directory name, so the roots need different names and must not overlap. |
| `ref` | remote default branch | Branch, tag or commit for every remote root; rejected when all roots are local. |
| `languages` | every language whose grammar is installed | Language ids to index, such as `["python", "typescript"]`; `typescript` also selects `.tsx` files. Files of other languages are skipped as `not_selected`; one that an earlier run indexed is still read, so edges to what is stored of it stay, and `files` and `total_bytes` bound these files apart from the selected ones. |
| `ignore` | none | Extra patterns in `.gitignore` syntax, applied at each root after its `.gitignore` and `.selfgraphignore` files. |
| `remove_missing` | `True` | Retire the files indexed before that this run did not index, except the ones skipped for their language, grammar, or being unreadable, and files under an unreadable directory. See [Incremental runs](#incremental-runs). |
| `scip` | none | SCIP index files built for the roots beforehand. See [Exact references from a SCIP index](#exact-references-from-a-scip-index). |
| `limits` | `files` 5000, `file_bytes` 1 MiB, `total_bytes` 50 MiB, `entries` 200000, `entities` 200000, `relations` 500000 | Bounds on the run. Pass only the ones to change. A file over `file_bytes` is skipped; going over any other bound raises before anything is written. |

## Remote repositories

A root may be an `https://`, `http://`, `ssh://`, `git://`, or `file://` git URL,
or an SSH path such as `git@example.test:team/app.git`.

```python
result = await graph.code.index("https://example.test/team/app.git", ref="v1")
```

```ts
const result = await graph.code.index("https://example.test/team/app.git", { ref: "v1" });
```

On MCP, local repository URLs are resolved and checked against the server's
working directory before any checkout or fetch. This includes `file://`,
`file:/absolute/path`, and `file:relative/path` forms. Percent escapes are decoded
and symbolic links are resolved on the source, so neither can bypass containment.
The repository's git directory and the common directory its `.git/commondir`
names must resolve inside the working directory too, and so must its `objects`
folder, every link in it, and every folder its `objects/info/alternates` names.
Every source in the call is checked before the first checkout. An outside source
raises `invalid_argument` with `field="roots"`. True network URLs and SSH paths
remain remote. SDK and CLI calls may index file URLs outside their working directory.

Only a URL root fetches. Local directories never access the network. Each remote
run initializes a fresh temporary repository, fetches only the requested ref at
depth 1, and checks it out without submodules. This works for branch names, tags,
and commit SHAs. The temporary directory is removed after success or failure.
The project is never run, built, or installed. Git must be installed; authentication
uses the user's existing git configuration. There is no checkout cache.

Git never prompts for credentials (`GIT_TERMINAL_PROMPT=0`). Each git command
gets 300 seconds, and an HTTP fetch that moves under 1000 bytes a second for 60
seconds stops. A command that runs out of time is killed with every helper it
started, and the call raises `invalid_argument` with `field="roots"` and a message
saying git did not finish in time. The MCP server fetches remote roots only when
it is [started with the opt-in](mcp.md#indexing-code).

Remote source paths always start with the last URL path segment without `.git`,
so `app.git` produces `app/src/main.py` even for a single root. Result `roots`
uses that repository name rather than the temporary path or a credentialed URL.
Multiple roots still require different directory names. Use a separate namespace
per codebase, as with local indexing. Fetch and ref failures, including missing
git, raise `invalid_argument` with `field="roots"` and a message suggesting what
to check. Git output and URLs are omitted from errors.

## Languages

| Language | Id | Extensions | Declarations | Imports | Calls |
|----------|----|------------|--------------|---------|-------|
| TypeScript | `typescript`, `tsx` | `.ts` `.mts` `.cts`, `.tsx` | functions, generator functions, declared functions, classes, methods and method signatures, interfaces, type aliases, enums, namespaces, `const f = () => ...`, class fields holding a function, and functions assigned to `exports.f`, `module.exports.f`, or a key of `module.exports = {...}`, quoted or not | `import`, `export ... from`, `require()`, `import()` | calls, `new`, JSX elements whose name starts with a capital, such as `<Widget/>`, or is a member, such as `<ui.button/>` |
| JavaScript | `javascript` | `.js` `.jsx` `.mjs` `.cjs` | functions, classes, methods, `const f = () => ...`, class fields holding a function, CommonJS exports as in TypeScript | same as TypeScript | calls, `new`, JSX elements as in TypeScript |
| Python | `python` | `.py` `.pyi` | functions, classes; a function in a class is a method | `import`, `from ... import` | calls |
| Java | `java` | `.java` | classes, records, interfaces, annotation types, enums, methods, constructors | `import` | method calls, `new` |
| Go | `go` | `.go` | functions, methods (named by receiver type), structs, interfaces and the methods they list, other types | `import` | calls, exported composite literals |
| Rust | `rust` | `.rs` | functions (methods inside `impl`, named by its type), structs, unions, enums, traits, type aliases, modules | `use` | calls |
| C | `c` | `.c` `.h` | function definitions, structs, unions, enums with a body, typedefs | `#include` | calls |
| C++ | `cpp` | `.cc` `.cpp` `.cxx` `.hpp` `.hh` `.hxx` `.cu` `.cuh` | as C, plus classes, namespaces, and `Type::method` definitions | `#include` | calls |
| C# | `c_sharp` | `.cs` | classes, records, structs, interfaces, enums, namespaces (block and file-scoped), methods, constructors | `using` | calls, `new` |
| Kotlin | `kotlin` | `.kt` `.kts` | classes, interfaces, objects, type aliases, functions (extension functions are named by receiver type) | `import` | calls |
| Ruby | `ruby` | `.rb` `.rake` | modules, classes, methods, singleton methods | `require`, `require_relative` | calls |
| PHP | `php` | `.php` `.phtml` | namespaces, classes, interfaces, traits, enums, functions, methods | `use` | function, method, and static calls, `new` |
| Shell | `bash` | `.sh` `.bash` | functions | `source`, `.` | commands |
| Lua | `lua` | `.lua` | named functions | `require()` | calls |
| Scala | `scala` | `.scala` `.sc` | classes, objects, traits, enums, types, functions | `import` | calls |
| Elixir | `elixir` | `.ex` `.exs` | `defmodule`, `def`, `defp`, `defmacro` | `alias`, `import`, `require`, `use` | calls |
| Solidity | `solidity` | `.sol` | contracts, libraries, interfaces, structs, enums, user types, functions, modifiers | `import` | calls |
| Julia | `julia` | `.jl` | modules, functions in long and short form (`f(x) = ...`), macros, structs, mutable structs, abstract types | `using`, `import`, `include("file.jl")` | calls, broadcast calls, macro calls |

A `.h` header is read as C++ when its root holds C++ sources and the header uses
C++ syntax, such as a class, a namespace, or a template. Export and annotation
macros the grammar cannot parse, such as `class EXPORT Name` or a trailing
`GUARDED_BY(mu)`, are read as blank space, and so are the directives of an `#if`
block without an `#else`, so its body parses as plain code.

A Kotlin file that does not parse as written is read again with a `;` before the
closing brace of each body on one line, such as `class A { fun go() = 1 }`, which
the grammar needs there.

Swift (`.swift`), Dart (`.dart`), R (`.r`), and SQL (`.sql`) are recognized but
not parsed yet: no grammar for them is published at one version on both PyPI and
npm, so the two SDKs could not build the same graph. Their files are skipped with
the reason `no_grammar`.

Parsing works on syntax alone. A file with a syntax error is still indexed with
what the parser recovered, and each error line is reported as a notice. A file
that holds merge conflict markers, `<<<<<<<`, `=======`, and `>>>>>>>` at the
start of a line, is skipped as `merge_conflict` and keeps what an earlier run
indexed for it.

The TypeScript grammar misreads some valid code. It reports a syntax error, and
can lose declarations, for a type argument that holds `typeof import(...)`, as in
`const b = () => load<typeof import("x")>()`, which loses the declaration after
it, and for a value named `using` followed by `!`, as in
`(using: any) => go(using!)`, which can lose its own function and the next one.
A value named `unique` after `<` only gives the notice.

## The graph

| Entity type | Id | Name | Properties |
|-------------|----|------|------------|
| `File` | `file:<path>` | the path | `path`, `language`, `lines`, `digest` |
| `Function`, `Method`, `Class`, `Interface`, `Struct`, `Enum`, `Type`, `Namespace` | `<type>:<path>:<qualified name>` | the qualified name, such as `Service.run`; the plain name is an alias | `path`, `language`, `line`, `column`, `end_line`, `end_column`, `signature` (the first line, up to 500 characters), and on a `Function` or `Method` `exported` ([what counts](#what-counts-as-exported)) |
| `Module` | `module:<language>:<name>` | the module as imported; a Python relative import inside a package that sits at the top of a root or of `src/` is named by its dotted module name, so `from .core import x` and `import pkg.core` share one module, and any other relative import by the path it leads to | `language`, `relative` |
| `Table` | `table:<path>:<model qualified name>` | the mapped table name | `path`, `language` |
| `CallSite` | `callsite:<path>:<callee>` | the callee as written, such as `self.store.get`; a chained call leaves out the arguments and comments of the calls before it, such as `fetch().then`, and further chains in the file with the same name get `#2`, `#3` in their ids, in document order | `path`, `language` |
| `Endpoint` | `endpoint:<method>-<path>`, such as `endpoint:get-/users/{id}` | the method and path, such as `GET /users/{id}` | `method`, `path` |

| Relation | From | To | Properties |
|----------|------|----|------------|
| `CONTAINS` | a file, or the declaration a declaration is nested in | the declaration | `line` |
| `USES_MODULE` | a file | a module it imports | `lines` |
| `IMPORTS` | a file | an indexed file one of its imports names | `lines`, `resolution` |
| `REEXPORTS` | a file | an indexed file it re-exports from, as in `export * from "./helpers"` or `export * as ns from "./helpers"` | `lines`, `resolution` |
| `CALL_SITE` | the innermost declaration around the call, or the file for top-level code | the call site | `lines`, and `unresolved`, the number of these calls with no `CALLS` or `CONSTRUCTS` relation, when there are any |
| `CALLS` | the caller, as for `CALL_SITE` | the function or method the call reaches | `lines`, `resolution` |
| `CONSTRUCTS` | the caller, as for `CALL_SITE` | the class or other type the call builds | `lines`, `resolution` |
| `MAY_CALL` | the caller, as for `CALL_SITE` | a function the call may reach, see [Possible calls](#possible-calls) | `lines`, `resolution` (`event` or `field`) |
| `REFERENCES` | the innermost declaration around a function passed as an argument or assigned by name, as in `map(helper, xs)` or `p.then(helper)`, or the file for top-level code | the function or method the name resolves to | `lines`, `resolution` |
| `EXTENDS` | a type | an indexed type it names as a base | `lines`, `resolution` |
| `MAPS` | a recognized model class | its table | `lines`, `resolution` (`declaration`) |
| `READS`, `WRITES` | a function or method | a table reached through a recognized model surface | `lines`, `resolution` (`member`) |
| `IMPLEMENTS` | a type that is not an interface | an indexed interface it names as a base, or in Go one its methods satisfy, see [Go interfaces](#go-interfaces) | `lines`, `resolution` |
| `EXPOSES` | the handler of an HTTP route, see [Endpoints](#endpoints) | the endpoint | `lines`, and `resolution` for a handler passed by name |
| `REQUESTS` | the caller of an HTTP client call, as for `CALL_SITE` | the one endpoint its literal path matches | `lines`, and `resolution`, see [Client calls](#client-calls) |

A method defined outside its type, such as a Go method, a Rust `impl` method, a
C++ `Type::method` definition, or a Kotlin extension function, is qualified by
that type: `func (s *Store) Read()` is `Store.Read`. A Julia method of another
module's function keeps its qualifier, so `Base.show(io, c) = ...` is named
`Base.show`, and a Julia macro is named as it is called, `@twice`. A method
written in an object literal is qualified by the variable, assignment, or keys
that hold the object, so the method in `const a = { act() {} }` is `a.act`. A
Rust `use std::{fs, io::Read};` names one module per path, `std::fs` and
`std::io::Read`, so `std::fs` is the module a plain `use std::fs;` names. Lines and
columns count from 1, and columns count characters. JavaScript and TypeScript share the module
language `javascript`, and C and C++ share `c`.

Each language's own kinds map to these types: a Rust or PHP trait, a Scala
trait, and a Java annotation type are an `Interface`; a Rust, C, or C++ union is
a `Struct`; a Java or C# record, a Kotlin or Scala object, and a Solidity
contract or library are a `Class`; and a Ruby module, a Rust `mod`, and a Julia
module are a `Namespace`.

## Resolution

Resolution never guesses: a call or import is linked only when what the source
and the project files say settles its target, and `resolution` records how
(`scope`, `import`, `member`, `path`, or `methods`, and `scip` for a call that a
[SCIP index](#exact-references-from-a-scip-index) settled; client calls have
[their own](#client-calls)). Anything else stays a call site or a
module. Nothing is matched by a name's spelling alone.

### Imports

An import that names a file inside the roots links the two files with `IMPORTS`, or
`REEXPORTS` for a re-export. `resolution` is `path`. One that names a declaration, such as
a Java class or a Rust function, links to the file that declares it.

- **Python** looks at leading dots, packages with `__init__.py`, next to the importing
  file, in its parent folders, at the top of the roots, and in a top-level `src/`. A
  standard library name such as `import json` is looked up only at the top of the roots,
  so a sibling `json.py` does not capture it.
- **JavaScript and TypeScript** try the usual extensions and `index` files.
- `from . import b` links the file to `b.py` and also to the package's
  `__init__.py`, since the import reads `b` from that package.
- An `unresolved_import` notice means a Python import names an indexed top-level package
  but reaches no indexed file, so calls through it are not linked. A stub-only folder such
  as `typings/requests` does not count as a package.

### Calls

A call is linked to a declaration only when the scopes around it determine the target:

| Nearest binding of the name | Linked to | `resolution` |
|-----------------------------|-----------|--------------|
| A declaration in an enclosing scope | That declaration | `scope` |
| An import, such as `from a import helper` | The declaration that file binds at its top level, through re-exports, `export *`, and `export * as ns` (so `bar.ns.helper()` reaches `helper`) | `import` |
| A variable, such as `f = helper` | The declaration, when every assignment in that scope names the same one | `scope` |
| A parameter, or nothing | Nothing. It stays a call site. | none |

A Python decorator is a call too: `@logged` calls `logged`, and `@deco_arg(3)` calls `deco_arg`. Every call keeps its `CALL_SITE` either way.

A call through a receiver resolves when the receiver names a type:

| Call | Finds | `resolution` |
|------|-------|--------------|
| `self.render()`, `this.render()` | `render` on the enclosing class | `member` |
| `super.render()` | `render` on its bases, not the interfaces it implements | `member` |
| A bare `render()` in a class, in Java, C#, Kotlin, Scala, C++, Ruby, and Solidity | `render` on the enclosing class | `member` |
| `util.tweak()`, `Widget.create()` | What the import or declaration binds | `import` or `scope` |
| `root.attr("id")`, where `root` is a field | `attr` on the field's type | `member` |

- **Inherited members** are looked up through the bases, nearest first. Scala goes
  through mixed-in traits last to first.
- **Overloads** in Java, C#, Kotlin, and Scala are picked by the number of arguments, from
  the nearest type that accepts the count. If a farther type has another such overload with
  different parameter types, the call stays a call site.
- **Local functions** in Kotlin and Scala shadow a member of the same name when they accept
  the arguments.
- **Extensions**, C# `this Document doc` and Kotlin `fun String.shout()`, resolve on the
  class they extend, its subclasses, or a declared type outside the roots. When nothing is
  known of the receiver and no type declares that member, they resolve if the file sees
  only one of that name.

In TypeScript and JavaScript, parentheses, `!`, `as`, `satisfies`, and `<T>` around a
callee or its receiver do not change what a call links to, except that `(x as Box).run()`
links to `Box.run` when `Box` is inside the roots.

A receiver held in a variable, parameter, or field resolves through the type it
holds, and `resolution` is `member`. The type comes from a declared type such as
`store: Widget` or `items: list[Item]` (a `for` loop over it binds an `Item`), a
constructor call such as `w = Widget()`, an `isinstance` check, or a call to a
function whose declared return type, or the one type all its `return`
statements agree on, is a class. When the bindings of a variable in its scope
disagree, or nothing names its type, as for `service.save()` on an untyped
parameter, the call stays a call site.

A type that names a base declared inside the roots links to it with
`IMPLEMENTS` when the base is an interface and the type is not, and with
`EXTENDS` otherwise. The evidence quotes the base as written, and `resolution`
says how its name was bound.

### Go interfaces

A Go type satisfies an interface without naming it, so the index compares their methods as
the compiler does. A type gets `IMPLEMENTS` with `resolution` `methods` to each indexed
interface whose methods it all has, with the same parameter and result types.

- Methods with a pointer receiver count, and so do methods of embedded structs,
  interfaces, and aliases of a pointer, such as `type P = *Base`. A field or method nearer to the type hides one of the same name, and two at
  the same depth cancel out.
- Types are compared by what they resolve to. `Item` in its own package and `model.Item`
  elsewhere are one type, two packages that each declare `Item` have two, and renamed
  imports, aliases, `byte` and `uint8`, and `any` and `interface{}` are followed.
- An unexported method matches only one of the same package.
- An alias, such as `type A = Server`, is the type it stands for: a call on its value links to the methods of
  `Server`. A type defined from a struct, such as `type D Server`, has the fields of `Server` and the
  methods its embedded types promote, but not the methods declared on `Server`.
- A type defined from an interface, such as `type Saver Store`, is linked like the
  interface, and a call on its value links to the method the interface lists.
- The evidence quotes the first line of the type's declaration, in the file that declares
  it. The type is what gains the link, and it has such a line even when every method comes
  from elsewhere. When a method in another file changes, the next run updates both files.

There is no link when the source does not settle the match:

- The interface is empty, generic, or a constraint such as `~int | string`, or it embeds
  one from outside the roots, such as `io.Reader`.
- A signature uses a type parameter, a struct or interface written in place, an array length
  that is not a plain number, or a type of a cgo package.
- The method would come through an embedded type from outside the roots, or the type's package
  has a syntax error that could hide a nearer one.
- The method is in a file for one system, a test, or a build constraint, and the type is not
  in a file with the same one. Such a method still blocks an embedded method of its name with
  another signature.

An interface that satisfies another gets no link, and neither does an alias. A run checks up
to 1,000,000 pairs of a type and an interface that share a method.

A call on a value whose declared type is an interface links to the interface's method with
`CALLS`, not to the methods of the types that satisfy it, since the source does not say which
one runs. The `IMPLEMENTS` links into the interface list the candidates.

### Possible calls

Some calls run whatever was registered before. They are stored as `MAY_CALL`,
apart from `CALLS`, from the code that triggers the call to each function it may
run. The evidence quotes the trigger, and a link is retired when the trigger or
the registration is gone, also when they are in different files.

```ts
import { EventEmitter } from "node:events";

const bus = new EventEmitter();
function onSave() {}
bus.on("save", onSave);
export function fire() { bus.emit("save") } // fire MAY_CALL onSave
```

| Trigger | Links to | `resolution` |
|---------|----------|--------------|
| `emit("name")` in JavaScript and TypeScript | Each named function passed to `on`, `once`, or `addListener` for the same literal name on the same emitter | `event` |
| `p->fn(...)` or `t.fn(...)` in C and C++ | Each function stored in that field of that struct type | `field` |

- **The same emitter** is the same variable where it is declared, also through an import
  of it, or the same field of the same class, such as `this.bus`. A field that a base
  class sets is shared with its subclasses, except a private `#field`. An `emit` on it reaches the handlers registered
  in the same class, in the classes it extends, and in the classes that extend it, never those of another subclass of
  the same base. Two emitters never mix, whatever they are called.
- **Nothing checks that the object is an emitter.** The `emit` of a socket client sends to
  the other side, but still links to the handlers of that name on the same variable.
- **`off` and `removeListener` are not read**, so a handler that is removed again keeps its
  link. Inline functions, `handler.bind(this)`, chained `.on(...).on(...)` calls after the
  first, and `on` or `emit` on `this` itself give no link.
- **A struct type** comes from declared types: of variables, parameters, fields, casts, and
  typedefs, in the file and the headers it includes. Structs that share a field name, or
  even their own name in different files, stay apart. `auto` and the result of a call have
  no declared type here, and fields inherited from a C++ base class are not followed, nor taken for a variable of the same name.
- **A field is filled** by a designated initializer, by position, or by an assignment such as
  `p->fn = add`. Position counts only while each value surely fills one field. It stops at a
  macro call, a macro that holds a comma, a nested struct without its own braces, or a value
  for a field whose type is not indexed, and is not used when an `#if` sits inside the struct
  or its initializer.
- One call links to at most 64 functions. A `possible_calls_cut` notice gives the line and
  the full count when there are more.

`impact` does not follow `MAY_CALL` unless `types` names it. `neighbors` and `find_path`
walk every relation type unless you give them `types`, and `retrieve` always reads them all.

### Other languages

| Language | How an import finds its file |
|----------|------------------------------|
| Go | Reads the module path in the nearest `go.mod`, and in the others of the index. An import names every file of a package directory, by the last path segment before a version suffix such as `/v5`. |
| Rust | Follows `crate::`, `self::`, and `super::`, `mod.rs` files, inline modules, nested `use` groups, and the crate names in the `Cargo.toml` files, so tests and examples reach `src/lib.rs`. |
| Java, Kotlin, Scala, C# | Group files by declared package or namespace, so `src/test/java` sees `src/main/java`. An import names a package, a class, or a nested class. Scala also looks in the enclosing packages. C# `using static`, `global using`, and aliases work. |
| PHP | Maps a namespace to folders. |
| C, C++, Ruby, Shell, Lua, Solidity | Look next to the file and at each root. |
| Julia | `include("file.jl")` names a file. `using` and `import` name modules. |
| TypeScript, JavaScript | `paths` and `baseUrl` in the nearest `tsconfig.json` or `jsconfig.json` map aliases; comments and trailing commas in them are accepted. A `package.json` `name` maps to the file the package names as its entry, so workspace packages, and roots indexed together, resolve across each other. |

- A Rust generic receiver resolves to the one trait inside the roots that bounds it. A
  method defined in impls in several files stays ambiguous. A call never resolves to a type
  alias or an associated type.
- A C# `#if` block keeps only its first branch. A Kotlin `context(...)` line before a
  declaration is read as blank.

Project files are read at the top of each root and in every folder below it that no ignore
rule skips. They are never run, and nothing outside the root is read. See
[Packages of a monorepo](#packages-of-a-monorepo).

A plain name that no enclosing scope or import binds is looked up in the
language's package, with `resolution` `scope`:

- Go: the files in the same directory.
- Java, Kotlin, and Scala: the files that declare the same package, and the
  packages a chained Scala `package` clause opens; C#: the enclosing namespace
  and each namespace around it. A name two files declare stays unresolved, unless
  only one of them parses without errors.
- C, C++, Ruby, Shell, Solidity, and Julia: first the files a file includes or
  requires, directly or through others, nearest first.
- C, C++, Ruby, PHP, and Julia: then the whole root. The name resolves only
  when exactly one file of the same language in the same root declares it at its
  top level; two definitions leave the call a call site. A Julia `module` block
  does not open a scope, so the functions in it count as top level. A C or C++
  `static` function is never visible from another file, and a definition in
  another root is never used. C and C++ do not see each other this way, and `.h`
  headers count as C.

A call on another call's result, such as `make().render()` or
`super().__init__()`, resolves through the type the inner call returns, with
`member`. A Lua module that returns a table, as in `local M = {}` and
`return M`, exposes the functions defined on it, so `util.helper()` after
`local util = require("util")` reaches `M.helper`.

### Packages of a monorepo

One root can hold many packages. An import from one to another links like any other import:

| Project file | What it does |
|--------------|--------------|
| `package.json` with `workspaces` (a list, or `packages` in an object), `pnpm-workspace.yaml` | Each package it names resolves by its `name` for the files at or below that workspace file, and for other roots. |
| `tsconfig.json`, `jsconfig.json` | A file uses the nearest one at or above it. `paths` and `baseUrl` also come from the files it `extends` by a relative path; the last file that states one wins, also with `{}` or `null`. |
| `go.mod` | A Go file belongs to the nearest one. Modules resolve each other by module path, the longest match first, and a folder with its own `go.mod` is not part of the module above it. |
| `Cargo.toml` | A Rust file belongs to the nearest one. Crates resolve each other by crate name. |

- A name that two packages share links to neither, except inside a package of that name.
- A package's entry is its `source`, its `exports`, its `module`, then its `main`. `exports` counts where a
  key without `*` spells out paths, also under conditions such as `import`; when the
  conditions lead to different indexed files, the import stays unlinked, and so does one that only a `*` key covers.
  An `exports` entry with no path, such as `null`, closes the package to that import.
- When a path names a built file outside the index, such as `dist/index.js`, it stands for the source file of the
  same name, `index.ts` or `src/index.ts`. Only an output folder such as `dist`, `build`, `lib`, or `dist/esm` is left
  out, so `dist/react/index.js` stands for `src/react.tsx` or `src/react/index.ts`, never for `src/index.ts`. With both, the import stays unlinked; with neither, the next field
  counts. A path over 256 characters stands only for itself.
- `@s/ui/button` is `button` in the package, then `src/button`, unless `exports` has a key for it.
- Workspace patterns take `*`, `**`, `?`, `[a-z]`, and a leading `!`, which excludes a package wherever it stands in the
  list. `{a,b}` is not expanded. A pattern that leaves the folder of its file names nothing. A file with over 500
  patterns, or one over 256 characters, names no package.
- `pnpm-workspace.yaml` is read only as a `packages:` list with one `- pattern` to a line, plain or quoted, with
  comments. A `[a, b]` list, an anchor, an escape, or a block value makes the whole list unread.
- An `extends` that names a package, a `go.work`, `replace` lines, renamed Cargo dependencies, and lock files are not read.

A project file over 256 KiB or not in UTF-8 is not used. A nested one gives a `nested_project_file` notice, and so does
a `go.mod` with no module path or a `Cargo.toml` with neither a crate name nor a `[workspace]`. The
files read count toward `total_bytes`. When only a project file changes, the next run updates the links in the
files it affects.

### Exact references from a SCIP index

[SCIP](https://github.com/scip-code/scip) is a file format in which a compiler or
type checker records what each name in a project refers to. Pass such a file and
the calls it settles are linked as it says, also those on an untyped parameter.
SelfGraph only reads the file. Build it first with the indexer for your language,
in the folder you index or one above it, for example `scip-python index .`,
`scip-typescript index`, `scip-go`, or `rust-analyzer scip .`.

```bash
selfgraph code index . --scip index.scip
```

```python
result = await graph.code.index(".", scip=["index.scip"])
```

```ts
const result = await graph.code.index(".", { scip: ["index.scip"] });
```

- A call whose name the index ties to one function or type declared in the roots
  links to it with `resolution` `scip`, whatever the usual rules say. A
  constructor call links to its type.
- When the index names several declarations and the usual rules chose none of
  them, or it names a function of the same name in another package, the call gets
  no link.
- In every other case, and in every file the index does not cover, the usual rules
  decide: the index has no entry for the call, it names a variable or a macro, or
  it has no definition for the symbol. A callee of 200 characters or more is not
  looked up.
- Only `CALLS` and `CONSTRUCTS` change. Entities, ids, evidence, and lines stay
  the same. The next run without `scip` retires the links only the index gave.
- Pass several files for several projects. Paths are matched by the index's
  `project_root`, or, for an index built in a copy elsewhere such as a container,
  by the folder names around the roots. A path that fits files of two roots is not
  used. An index that names no indexed file gives a `scip_unmatched` notice.

An index describes the text it was built from. Each document is checked against
its file: the text at every position has to fit the symbol recorded there. When
one does not, as after an edit that moves or renames something, the document is
left out, the file is resolved as usual, and a `scip_stale` notice names it. The
check cannot see an edit that leaves the recorded names in place, such as a
changed string, a new type for a variable, or in TypeScript the same import from
another module, and it cannot see that an edit in another file changed what a call
reaches. Build the index again after changing code.

A SCIP file that is missing, damaged, or not a regular file fails with
`invalid_argument` and `field="scip"` before anything is written. So do files over
128 MiB, 100,000 documents, or 2,000,000 occurrences together. SelfGraph never
opens a path the file names.

## Impact

`graph.code.impact` follows `CALLS`, `CONSTRUCTS`, and `REFERENCES` from a code
entity to a fixpoint, past the 4 hops of `neighbors`: with `direction="in"` (the default)
it lists everything that reaches the entity, which is what a change to it can
break, and with `"out"` everything it reaches. While it follows `CONSTRUCTS`,
the walk also takes the `CONTAINS` relation between a class and its
constructor, so constructing a class reaches what the constructor calls, and
the callers of a constructor include the code that builds its class. A
constructor is a method named by the language's `initializers`, such as
`__init__` or `constructor`, or with `named_initializers` a method named after
its class, as in Java and C#. In those languages the walk also takes the
`EXTENDS` relation between a class that declares no constructor and its bases, so a
change to a base constructor reaches the code that builds such a subclass. With
several bases it takes each one, whichever constructor runs.

A call through a base type links only to the base's method, since the receiver's
runtime type is not known. So `impact` on an override, such as `Child.run`, leaves
out the callers of `Base.run` that may reach it. Run `impact` on the base method
too to see them.

```python
callers = await graph.code.impact("function:src/app/models.py:format_name")
for hit in callers.reached:
    print(hit.distance, hit.entity.id, hit.via.from_entity)
```

```ts
const callees = await graph.code.impact("function:src/app/main.py:main", { direction: "out", max_depth: 3 });
```

| Option | Default | Meaning |
|--------|---------|---------|
| `direction` | `"in"` | `"in"` for what reaches the entity, `"out"` for what it reaches. |
| `types` | `CALLS`, `CONSTRUCTS`, `REFERENCES` | The relation types to follow instead, such as `["CALLS", "IMPORTS"]`; with a schema, an alias matches its type. Add `MAY_CALL` to follow [possible calls](#possible-calls) too: `["CALLS", "CONSTRUCTS", "REFERENCES", "MAY_CALL"]`. |
| `max_depth` | none | The most hops. Without it the walk goes on until nothing new is reached. |
| `limit` | 500 | The most entities to return. `truncated` is true when more were reachable. |
| `as_of`, `known_at` | now | Walk the relations valid then, or only what the graph held then, as `neighbors` does. |
| `at_commit` | none | Walk the graph as indexed at a git commit; see [Reading at a commit](#reading-at-a-commit). |
| `tests` | `false` | List only what is in test code; see [Tests that reach a symbol](#tests-that-reach-a-symbol). |

The result has `start`, `reached`, and `truncated`. Each entry in `reached` is
`{entity, distance, via}`: `distance` counts hops from the start, and `via` is
the relation that first reached the entity, the lowest relation id among those
from the level before. The walk is breadth first, so entries come nearest
first, then by id, and the same graph always gives the same result. It reads
one batched adjacency per hop and stops once `limit` entities are reached, and
skips deleted entities. A missing start raises `NotFoundError`.

`notices` says why the list may be short, each with a `path` (the start's, or
empty), a `code`, and a `message`:

| Code | When |
|------|------|
| `file_start` | The start is a file and nothing was reached, without `IMPORTS` in `types` or `tests`. |
| `not_code` | The start is neither a declaration nor a file, such as a `Person`, and nothing was reached. |
| `not_in_code` | The start is an indexed declaration that its file no longer declares at the time read. |
| `unresolved_calls` | With `direction="in"` and `CALLS` or `CONSTRUCTS` followed, the count of unresolved calls whose callee ends in the start's name, such as `service.save()` or `service.save::<u8>()` for `Store.save`. They may reach the start; the walk does not follow them. |

From the CLI, run `selfgraph code impact ID`, with `--out` for callees
([CLI](cli.md#code-impact)). The MCP tool is the read-only `code_impact`.

### Tests that reach a symbol

`tests=True` on `impact` or `change_impact` lists in `reached` only what is in
test code. The walk still goes through everything else, and only the tests
count toward `limit`. `distance` is 1 when a test uses the symbol itself, and
more when it gets there through other code.

```python
hits = await graph.code.impact("function:src/stats.py:total", tests=True)
files = sorted({hit.entity.properties["path"] for hit in hits.reached})
```

```ts
const hits = await graph.code.impact("function:src/stats.py:total", { tests: true });
```

Test code is told by its indexed path: a folder named `test`, `tests`, or
`__tests__`, or ending in `Test` or `Tests`, such as `commonTest` or
`App.Tests`; or a file named like `test_x.py`, `x_test.go`, `x.test.ts`,
`x.spec.ts`, `x_spec.rb`, `XTest.java`, `X.t.sol`, `tests.py`, or `conftest.py`. In
Rust, a declaration in a module named `test` or `tests` counts too. Helpers and
fixtures in those files are listed as well: a pytest test that only names a
fixture as a parameter has no call to it, so the fixture stands for it. Calls
in a callback, such as `it("...", () => ...)`, belong to the file, so the test
`File` is listed. Only calls the index resolved are followed, so an empty list
does not prove that no test covers the symbol.

### Endpoints that reach a symbol

`graph.code.endpoints` lists the [endpoints](#endpoints) whose route handler is
the symbol or reaches it, following the same relations as `impact`.

```python
hits = await graph.code.endpoints("function:src/db.py:load")
for hit in hits.endpoints:
    print(hit.distance, hit.endpoint.name, hit.handler.id)
```

```ts
const hits = await graph.code.endpoints("function:src/db.py:load");
```

This can print `1 GET /users/{id} function:src/app.py:get_user`. `distance`
counts hops from the symbol to the handler, and is 0 when the symbol is the
handler. An endpoint with several handlers is listed once, with the nearest.
Entries come nearest first, then by id. `limit` (default 500) bounds the list,
and `truncated` is true when more were found. A missing start raises
`NotFoundError`.

An inline handler, such as `app.get("/x", () => load())`, stands for the
function or file around it, so a symbol that file reaches at its top level lists
every endpoint registered inline there. Only calls the index resolved are
followed, so an empty list does not prove that no endpoint reaches the symbol.

From the CLI, run `selfgraph code endpoints ID`
([CLI](cli.md#code-endpoints)). The MCP tool is the read-only `code_endpoints`.

### Impact of a change

`graph.code.change_impact` (`changeImpact` in TypeScript) starts from a diff
instead of an id. It takes unified diff text, such as `git diff` prints, or
each path's changed `[start, end]` line ranges, and the same options as
`impact`. Each changed range maps to the innermost declarations whose `line`
to `end_line` it overlaps, or to the `File` when it falls in none. A hunk that
only deletes lines maps to the declaration around the place it deleted from. A
file the diff reports as renamed counts as changed in full, and the declarations
indexed under its old path as deleted.
The walk then starts from all of them at once.

```python
import subprocess

result = await graph.code.change_impact({"src/stats.py": [(2, 2)]})
diff_text = subprocess.run(["git", "diff"], capture_output=True, text=True, check=True).stdout
result = await graph.code.change_impact(diff_text, max_depth=2)
```

```ts
const result = await graph.code.changeImpact({ "src/stats.py": [[2, 2]] });
```

The result has `changed` (the declarations and files the diff touches, by
id), `reached` (as in `impact`, counting hops from the nearest changed entity),
`deleted`, `notices`, and `truncated`. `deleted` lists the ids of the
declarations the diff removed: retired declarations of the file whose last
indexed lines overlap the removed lines. A path the graph has not indexed
gives an `unknown_path` notice, and a range in no declaration a
`no_declaration` notice, instead of failing the call. Index the new side
first, with `code index` or the git hook; the diff itself is not indexed.

From the CLI, `selfgraph code impact --diff main...HEAD` runs
`git diff --unified=0` on the range, and `--since REF` is short for
`--diff REF...HEAD`, so it compares committed changes only and leaves out
uncommitted ones. `--diff` alone compares the work tree with `HEAD`, so it reads
what is staged or edited but not committed, without untracked files. Run
`code index` before it: the git hook indexes only what is committed, and line
numbers read against an older text can point at the wrong declaration. A changed
file whose present text is not indexed gives a `stale_index` notice. Add
`--tests` for the tests that reach the change; a test the diff itself touches is
in `changed`. Run it from the folder you indexed, so the diff's paths
match the indexed ones. An index of several roots, such as
`code index packages/api packages/web`, can't be matched from one folder.
`code_impact` takes the diff or the ranges as `changes`.

### Reading at a commit

When a root is in a git work tree, each `code index` run records its `HEAD`
commit once it has written and removed every file, as a new version of the
source `git-commit:<sha>` with `{"commit": "<sha>"}` in its metadata. A run
records the commit only when every file it indexed under that root matches it:
an uncommitted change or an untracked file leaves the commit out. A remote root
records the commit it fetched. A root outside git records nothing.

`at_commit` on `code.impact`, `code.change_impact`, `neighbors`, and
`retrieve` reads the graph as it stood at the end of the newest run that
recorded that commit, so a revert, a file rewritten only because another file
changed, and a deleted file all read as the commit has them. It sets
`known_at` to that time, so `known_at` and `at_commit` cannot both be given,
while `as_of` or a `valid_from` and `valid_to` range on `neighbors` and
`retrieve` still applies. A
short SHA works when it matches one recorded commit; when it matches several,
the call raises `ValidationError` naming them.

```python
result = await graph.code.impact("function:stats.py:total", at_commit="abc1234")
```

```ts
const result = await graph.code.impact("function:stats.py:total", { at_commit: "abc1234" });
```

A commit that was never indexed with a clean work tree has no record. Then
`at_commit` runs `git rev-list` in the current folder and takes the nearest
ancestor that has one; index on commit with `code hook install` to record each
commit. With no recorded ancestor, or outside the repository, it raises
`NotFoundError`. Commits that were never indexed are not back-filled.

From the CLI, pass `--at-commit SHA` to `code impact`, `neighbors`, and
`retrieve`; the MCP `code_impact`, `neighbors`, and `retrieve` tools take
`at_commit`.

## Unused functions

`graph.code.unused` lists the functions and methods in the index with no
incoming `CALLS`, `CONSTRUCTS`, or `REFERENCES`, by id.
A [possible call](#possible-calls) does not count, so a function that only a
table or an event runs is listed too.

```python
result = await graph.code.unused(skip_handlers=True, skip_tests=True, skip_exported=True)
for hit in result.unused:
    print(hit.entity.id, hit.unresolved_calls)
```

```ts
const result = await graph.code.unused({ skip_handlers: true, skip_tests: true, skip_exported: true });
```

This can print `method:src/store.py:store._drop 2`: nothing links to
`Store._drop`, but two calls such as `item._drop()` have a receiver the index
could not resolve, so it may still be in use.

| Option | Default | Meaning |
|--------|---------|---------|
| `skip_handlers` | `false` | Leave out what exposes an [endpoint](#endpoints). |
| `skip_tests` | `false` | Leave out test code, told as in [Tests that reach a symbol](#tests-that-reach-a-symbol). |
| `skip_exported` | `false` | Leave out what is [exported](#what-counts-as-exported). |
| `limit` | 500 | The most functions to return. `truncated` is true when there are more. |

`unresolved_calls` counts the unresolved calls whose last name is the
function's, from the `unresolved` count of each `CALL_SITE`.

The list is where to look, not what to delete. It also holds functions that run
without a call the index can link:

- Dynamic calls, such as `getattr(obj, name)()`, and functions kept in a list or
  returned. `unresolved_calls` does not count these.
- An override called through its base: the call links to the base's method.
- Methods the language calls, such as `__enter__` or `toString`.
- Constructors: building a class links to the class, not to its constructor.
- Overload signatures and interface methods.

A function that only calls itself, or two that only call each other, have a
caller and are not listed.

From the CLI, run `selfgraph code unused` ([CLI](cli.md#code-unused)). The MCP
tool is the read-only `code_unused`.

### What counts as exported

The index stores `exported` on each function and method: true when code outside
its file or package can use it by the language's own rule. A member also needs
its class to be exported, and a function inside a function never is.

| Language | Exported |
|----------|----------|
| TypeScript, JavaScript | In or named by an `export` statement, or assigned to `module.exports` or `exports`; class members that are not `private`, `protected`, or `#name` |
| Python | Named in the file's `__all__`; without a literal `__all__`, and for methods, a name that does not start with `_`, or a `__name__` |
| Java, C# | `public`, or a member of an exported interface; and `main` or `Main` |
| Go | A name that starts with a capital; and `main` and `init` |
| Rust | `pub`, not `pub(crate)`, or a member of a `pub` trait; and `main` |
| Kotlin, Scala, PHP | Not `private`, `protected`, or `internal` |
| C, C++ | Not a `static` function; every member of a C++ class, as access labels are not read |
| Elixir | `def` and `defmacro` |
| Solidity | `public` and `external` |
| Lua | Not `local` |
| Ruby, Shell, Julia | Every one; Ruby's `private` is not read |

In a language where names are public by default, such as Python, `skip_exported`
leaves out most functions, so leave it off for an application that nothing
imports. A graph indexed before these properties existed has no marks and no `unresolved`
counts, so `skip_exported` leaves out nothing and `unresolved_calls` is 0 until
`code.index` runs again.

## Commits

`graph.code.commits` records the commit messages of local git folders as
sources, linked to the code they change. It reads `git log` of `revisions`
(default `HEAD`, or a range such as `main..HEAD`), at most `limit` commits per
folder (default 100), and only the commits that touch the folder. It takes the
same roots as `code index` and names paths the same way (prefixed with each
root's folder name when there are several), so index the same roots first.

```python
result = await graph.code.commits("./myapp", revisions="main..HEAD")
result = await graph.code.commits(
    "./myapp",
    revisions="main..feature",
    pull_request={"number": 42, "title": "Guard avg", "body": "Avoids a division by zero."},
)
```

```ts
const result = await graph.code.commits("./myapp", { revisions: "main..HEAD" });
```

- Each commit is a source with id `commit:<sha>`, its message as text, its
  commit time as event time, and its `author`, `parents`, and changed `files`
  as metadata.
  These sources are separate from the `git-commit:<sha>` markers
  `code index` records for [`at_commit`](#reading-at-a-commit): `code commits`
  never writes or retires a marker, and `at_commit` never reads a `commit:`
  source.
- Its `Commit` entity (`commit:<sha>`, named after the subject line with
  control characters such as tabs turned into spaces, with `sha`, `author`,
  `parents`, and `committed_at`) links with `CHANGES` to each indexed `File`
  the commit touches. When the indexed file is the one the
  commit left (the file on disk has the indexed text, and git would store it as
  the commit's blob, after line ending conversion and filters), it also links
  to the innermost declarations its added lines fall in, as `change_impact`
  maps them. A merge commit counts its changes against its first parent.
- A commit whose message and links are unchanged costs no write. Commits never
  change, so a later run only adds links, for example once the files are
  indexed, and retires none.
- With an LLM configured, extraction also reads each message it writes, with
  the graph's extraction settings. A commit whose message is unchanged costs
  no call, even when its links change. Without one, only the deterministic
  facts above are written.
- With the graph's `redact` setting on (the default), messages and the pull
  request title and body are masked before they are hashed, extracted, or
  stored, as `insert.text` masks text, with the same `redacted` warning.
- Roots are checked as `code index` checks them, and a root outside a git
  working tree raises `ValidationError` "code root 'DIR' is not in a git working
  tree". Git reads only `safe.directory`, `core.autocrlf`, and `core.eol` from
  your system and global config, with global precedence, so a repository's own
  setting wins. Diff drivers (`textconv`, external diffs) never run, nor do
  hooks, `core.fsmonitor`, signature programs (`gpg.program`), or filter
  drivers that the repository's or a submodule's config names, and git never
  fetches missing objects, so a partial clone reads only what it holds.
- `pull_request` takes a pull request the caller read from its host: `number`,
  `title`, and an optional `body`. It becomes the source `pullrequest:<number>`
  with the title and body as text, and its `PullRequest` entity links with
  `INCLUDES` to every commit the run read, so pass the pull request's range as
  `revisions` and a `limit` that covers all its commits. Each run replaces that source, so a commit it no longer includes
  is retired. SelfGraph never fetches from a pull request host.

The result is a sync result: each source's status (`added`, `updated`, or
`unchanged`) with its insert result, and the warnings. From the CLI, run
`selfgraph code commits [DIR...]` ([CLI](cli.md#code-commits)), and
`code hook install --commits` records the commits after each index.

## Endpoints

A route registered with a literal path gives an `Endpoint` and an `EXPOSES`
relation from its handler, whose evidence quotes the line that registers it:

| Language | Routes | Method |
|----------|--------|--------|
| Python | `@<router>.get`, `.post`, `.put`, `.patch`, `.delete`, or `.route` on a function, such as `@app.get("/items/{id}")` | the decorator name; `route` reads `methods=[...]` and is `GET` without it |
| JavaScript, TypeScript | `app.get("/p", handler)` and `router.get(...)`, and `post`, `put`, `patch`, `delete`, on `app`, `router`, or any name the file binds to a call of `express`, `express.Router`, or `Router` as imported from `"express"`, such as `const api = express.Router()`; also each of those verbs chained off `.route("/p")` on such a name, as in `app.route("/p").get(h).post(h)` | the method name |
| Java | `@GetMapping`, `@PostMapping`, `@PutMapping`, `@PatchMapping`, `@DeleteMapping`, `@RequestMapping` on a method, after the class's `@RequestMapping` path | the annotation; `@RequestMapping` reads `method = RequestMethod.X` |
| Go | `http.HandleFunc("/p", h)`, `mux.HandleFunc`, and `Handle` on any receiver | a `"GET /p"` pattern, or `.Methods("GET")` or `.Methods(http.MethodGet)` chained on the call |

Nothing is guessed. A route whose path, methods, or prefix is not a plain literal, such
as an f-string, a template with `${...}`, or `methods=METHODS`, gives no endpoint.

**Paths**

- The path is the first string literal, or `value =` or `path =` in a Java annotation.
- `:name`, `<name>`, `<int:name>`, `{name:[0-9]+}`, and `{name:path}` all become `{name}`,
  so `/users/<int:id>` gives `/users/{id}`.
- A route that takes every method, such as `http.HandleFunc` without one or
  `@RequestMapping` without `method`, has the method `ANY`.

**Java**

- A mapping or class `@RequestMapping` that lists paths gives a route for each.
- A path without a leading `/` gets one. In other languages it is not a route.
- A mapping with no path, such as `@PostMapping()`, serves the class path. A class
  `@RequestMapping` with no path adds nothing.

**Express**

| Mount | Serves |
|-------|--------|
| `app.use("/api", api)` | Routes of `api` under `/api` |
| `app.use("/api", auth, api)` | The same; middleware is skipped |
| `app.use(["/a", "/b"], api)`, or a router mounted twice | Each path |
| A router mounted on a router | Both prefixes joined |
| `app.use(api)` | The root |
| `app.use(auth, api)`, `app.use(express.json(), api)` | The root; a first argument that is a name, a call, `new`, or `await` is read as middleware, even when it holds a path |

A first argument that can only be a path is read as one: a string, a template, a regular
expression, a sum such as `base + "/v1"`, or a choice such as `BASE || "/api"`. The router
must be mounted in the file that creates its routes.

A literal `prefix` on the FastAPI `APIRouter` or `url_prefix` on the Flask
`Blueprint` a route is registered on starts its path, when the file that
registers the route creates the router: `@router.get("/{id}")` after
`router = APIRouter(prefix="/users")` is `GET /users/{id}`. A router created with
`**options` or `*args` and no `prefix` of its own may hold one, so its routes give no
endpoint. A prefix given where
a router is mounted, such as `include_router(router, prefix="/api")`, is not
read.

The handler is the decorated or annotated function. A handler passed by name,
such as `getUser` or `s.getItem`, resolves the way a call to that name would, and
`resolution` says how. An inline function, or a name that does not resolve,
leaves the declaration around the registration, or the file for top-level code,
as the one that exposes the endpoint. Routes in several files with the same
method and path share one endpoint.

### Client calls

A client call whose URL is a string literal links its caller to an endpoint with
`REQUESTS`:

| Language | Client calls | Method |
|----------|--------------|--------|
| JavaScript, TypeScript | `fetch("/p")`, `fetch("/p", { method: "POST" })`, `axios.get("/p")` and `post`, `put`, `patch`, `delete`, `axios("/p", { method: "POST" })`, `axios({ url: "/p" })` and `axios.request({ url: "/p" })` | the `axios` function name, or the `method` key, plain or quoted as in `{ "method": "POST" }`, and `GET` without one; unknown when `method` is shorthand or a non-literal, or when the options of `fetch` are not an object literal, spread another object, or have a computed key |
| Python | `requests.get("/p")` and `httpx.get`, and `post`, `put`, `patch`, `delete`, `requests.request("POST", "/p")` and `httpx.request`; the URL may be given as `url=` | the function name, or the `method` argument of `request`, unknown when it is not a literal |
| Java | `RestTemplate` `getForObject`, `getForEntity`, `postForObject`, `postForEntity`, `postForLocation`, `patchForObject`, and `WebClient` `.get().uri("/p")` and the other methods | the method name |

An absolute URL matches on its path, and a query or fragment is dropped, so
`"https://api.example.com/users/7?full=1"` asks for `/users/7`. A path matches an
endpoint when it has as many segments and each one equals the template's or fills
a `{name}` parameter. When the call's method is known, the endpoint's must be the
same or `ANY`; when it is unknown, any method matches. The call is linked only
when exactly one endpoint in the graph matches, so `GET /users/me` with both
`/users/me` and `/users/{id}` declared, or a path served by two services under
different methods, stays unlinked. A template literal with `${...}`, a
concatenation, or a variable is never read as a URL. An `axios` call whose config
sets `baseURL` is not linked, since its path may differ. Nor is `axios(...)` or
`axios.request(...)` when its config is not an object literal, spreads another object,
or has a computed key, which leaves both the method and the path open. The config is the last argument each `axios`
function takes: a `baseURL` in the body of `post`, `put`, or `patch` is data.

`resolution` says how well the call settles the endpoint, best first:

| `resolution` | The call |
|--------------|----------|
| `route` | gives the method and a path without a host |
| `host` | gives an absolute URL, whose host is not checked, so it may be another service, or passes `axios.get` and the other methods a config that may set `baseURL`: one that is not an object literal, spreads another object, or has a computed key |
| `method` | leaves the method unknown |
| `name` | is made on a parameter, a variable, or an indexed declaration that is only named like the client, such as `fetch` in `load({ fetch })` |

A call gets the lowest that applies. When a caller reaches one endpoint with several
calls, the relation has the best of them.

## Table mappings

Table detection reads direct syntax declarations and literal names only. Both
SDKs recognize these conventions:

| Language | Declaration | Access surface |
|----------|-------------|----------------|
| Python | `__tablename__ = "accounts"` directly on a class | `Model.query.all`, `first`, `get`, `filter`, `filter_by`, `count` read; `update`, `delete` write |
| Python | `class Meta` with `db_table = "accounts"` directly inside a class | `Model.objects.all`, `get`, `filter`, `exclude`, `count`, `first` read; `create`, `update`, `get_or_create`, `update_or_create` write; typed instances' `save`, `delete` write |
| JavaScript, TypeScript, TSX | `static tableName = "accounts"` on a class | class `findAll`, `findOne`, `findByPk`, `count` read; `create`, `update`, `destroy` write |
| Ruby | `self.table_name = "accounts"` in a class body | class `find`, `find_by`, `where`, `all`, `count` read; `create`, `update`, `destroy`, `delete` write; typed instances' `save`, `delete`, `destroy` write |
| Java | `@Table(name = "accounts")`, or `@Entity` / `@Entity()` without a table annotation | mapping only; the latter uses the class name unchanged |
| C# | `[Table("accounts")]` on a class | mapping only |

A literal table name uses ASCII letters, digits, underscores and dots, starting
with a letter or underscore. Conflicting declarations, dynamic expressions,
getters and other conventions add nothing. Each model has its own table id,
so models in different files are not assumed to share a physical database.
A table name change keeps that model's table id stable.

Access edges require a function or method caller, an exact surface name and a
receiver settled by the existing scope, import and type resolver. Shadowed or
untyped receivers, unknown methods, chained query results and a surface replaced
by a declared method or a reassigned attribute remain unlinked. Every access retains its
`CALL_SITE`. Mapping and access edges carry evidence and participate in normal
source replacement and retirement. No database, query text, columns, joins,
foreign keys or migration files are analyzed.

Precision takes priority over recall. These conventions are separate from the
call-resolution benchmark below; no table-access accuracy percentage is claimed.

## Accuracy

[`benchmarks/code`](../benchmarks/code/README.md) compares the `CALLS` and
`CONSTRUCTS` edges with a reference resolver at each call site: Jedi for Python
and the TypeScript type checker for TypeScript and JavaScript. Measured on
2026-12-01, at each call whose target the reference finds inside the root:

| Root | Precision | Recall |
|------|-----------|--------|
| `src/selfgraph` | 100.0% | 99.7% |
| `typescript/src` | 100.0% | 95.4% |
| requests (`src/requests`) | 100.0% | 99.6% |
| ky | 100.0% | 96.6% |

Precision counts the calls both resolvers answer, and no root has a
disagreement. Counting every call SelfGraph links but the reference does not as
wrong gives 99.5%, 100.0%, 93.8%, and 100.0%; most of those are aliases the
reference does not follow. The calls left unresolved go through objects built at
run time, untyped parameters, or classes built by a function call. The
benchmark's README has the method and the commits measured.

## Ids

Ids follow the usual [id rules](resources.md#ids): they are canonical, so they are
lowercase with whitespace turned into `-`, so the path in an id is lowercase too:
read the path as written from `properties.path`. An id does not depend on line numbers,
so moving a function within its file keeps its id. Two declarations that would
share an id, such as overloads or names that differ only in case, are told apart
in document order: the second gets `#2`, the third `#3`. A Python `@overload`
signature is numbered after the other declarations of its name, so the
implementation keeps the plain id. Two files whose paths differ only in case,
such as `Widget.ts` and `widget.ts`, are told apart in path order, and the
second file's `#2` goes into the ids of what it holds, as in
`function:widget.ts#2:widget`.

```python
page = await graph.entities.list(type="Function")
paths = sorted({f.properties["path"] for f in page.items})
```
 An id longer than 1000
bytes is cut and ends with `~` and a digest of the whole.

The number follows document order on every run, so adding a declaration with the
same name above the others moves them: the old `#2` becomes `#3`, and what was
stored on `#2`, such as facts, certifications, and history, then belongs to the
code that now has that id. Look a numbered id up again after such an edit.

To get the id of a function you know by name, find it, then pass the id on:

```bash
selfgraph entity find connect --type Function
selfgraph code impact function:src/db.py:connect
```

Without `--type`, a function comes before the `CallSite` entities that share its
name, but other declarations with that name can come first.

## Sources and evidence

Each file is a source whose id is its path relative to its root, with forward
slashes, written as a [replacement](inserting.md#replacing-a-source) of that
source. Every relation carries one evidence record per occurrence: the source id,
a quote of the declaration, import, or call (up to 2400 characters for a
declaration and 1200 for the others), and `start_offset` and `end_offset`, which
count characters in the file, so `text[start_offset:end_offset]` is the quote.

The result lists every file with its `status` (`added`, `updated`, `unchanged`,
or `removed`, see [Incremental runs](#incremental-runs)), `language`, `source_version`, `entities` and `relations`
counts, and `source_diff`. `notices` lists syntax errors, declarations skipped
because their name holds a control character, Python imports of an indexed
package that reach no indexed file, unreadable ignore files, and
nested `go.mod` and `Cargo.toml` files that resolution does not read,
`ignored` counts the paths the ignore rules excluded, `totals` counts the run
(`files` by status, `skipped`, `skipped_by_reason`, `calls` of the indexed files
as `resolved` to a `CALLS` or `CONSTRUCTS` edge and `unresolved`, the `entities`
and `relations` the indexed files state, and the relations `retired`), and
`skipped` lists each file that was not indexed with its `reason`:

| Skip reason | Meaning |
|-------------|---------|
| `unsupported` | No language claims the file's extension. |
| `generated` | A minified, generated, or declaration file: `*.min.js`, `*.d.ts`, `*.generated.ts` and their variants. |
| `not_selected` | The language is not in `languages`. |
| `no_grammar` | The language is recognized but has no grammar yet. |
| `grammar_missing` | The language's grammar package is not installed. |
| `too_large` | The file is larger than `file_bytes`. |
| `binary` | The file holds a NUL byte. |
| `not_utf8` | The file is not valid UTF-8. |
| `unreadable` | The file cannot be read. |
| `unparsable` | The parser could not read the file. |
| `merge_conflict` | The file holds git conflict markers, lines starting with `<<<<<<<`, `=======`, and `>>>>>>>` in that order; the message names the line. |
| `source_taken` | Another insert, such as `insert.text`, stored a source under the file's path. [Retire it](resources.md#sources) or store it under another id. |

## Incremental runs

Run `graph.code.index` again after an edit and only what changed is written:

- A file whose text and facts match its current source version is `unchanged`.
  It costs no write and its `source_diff` is null; only the first run on a graph
  an earlier release indexed marks each file as indexed. Text is read as
  [`insert.text`](inserting.md#replacing-a-source) reads it, with LF line
  endings and no leading BOM, so a checkout that only changes line endings
  leaves every file `unchanged`, and lines and offsets count into that text.
- A changed file is `updated`: its source is replaced, so a declaration, import,
  or call it no longer holds is retired, and `source_diff` lists the relations
  added, kept, and retired.
- A file whose text is unchanged but whose resolved calls or imports changed,
  because a file it uses changed or was deleted, is `updated` too, and the edges
  it no longer states are retired.
- A file whose `File` entity was deleted, as with `entities.delete`, is `updated`
  also when its text is unchanged, and so is each file that imports it, which
  brings back the edges the delete removed. When the file is gone too, it is
  `removed`. A file whose source was retired as well is `added`.
- A new file is `added`.
- A run that is stopped part way leaves the files before that point indexed, and
  the next run finishes the rest. SQLite and Kuzu commit each new file as a whole.
  On a store that commits every statement on its own, the file being written can
  be stored in part until the next run completes it.
- With `remove_missing` (the default), a file indexed before that this run did
  not index, because it was deleted, renamed, ignored, or skipped as
  `too_large`, `binary`, `not_utf8`, or `unparsable`, is
  `removed`: its source is retired like a replaced source with no facts. Its
  entities stay, but no current relation reaches them through it, and `search`,
  `retrieve`, and `entities.find` leave out one that nothing else still states.
- A file this run skipped as `not_selected`, `no_grammar`, `grammar_missing`,
  `unreadable`, or `merge_conflict`, or any file under a directory that raised `unreadable_directory`,
  keeps what an earlier run indexed for it.
- A file whose path is the id of a source another insert wrote, such as a note, is
  skipped as `source_taken`, also when that insert added facts to the file's own
  text. The run neither replaces nor retires that source, and an earlier index of
  the file stays as it was. Other files link only to what that index holds. After
  `sources.retire`, the next run indexes the file again.

A second index of an unchanged folder with the same options skips parsing and returns
the recorded result, unless something else wrote to the namespace in between. The
record is kept per SDK: after a run from the other SDK, the next run parses again.
The read-only `postgres` store keeps no record, so parsing is never skipped there.

Each file that retired relations adds one `fact_retired_by_source` warning that
counts them, such as `40 relations were retired: source util/text.py was
removed`, and its `source_diff.retired` lists their ids. `totals.retired` sums
them over the run.

A renamed file shows as `removed` under its old path and `added` under its new
one, also when only letter case changed, which retires the old path even with
`remove_missing=False`. Nothing is deleted, so [`diff`](diffs.md)
and `as_of` still show the old code. Pass `remove_missing=False` to keep the
files a run did not find.

Index the same root each time, since paths are relative to it. After indexing
`myapp`, indexing `myapp/src` on its own adds `src/util.py` again as `util.py`
and, with `remove_missing`, retires every file of `myapp`. A `file://` URL of a
local repository names its paths after the repository, as a remote URL does, so
indexing the path and then the URL retires every file and adds it again. A run
that retires every file an earlier run indexed warns
[`code_root_changed`](errors.md#code_root_changed).

From the command line, `selfgraph code index DIR --watch` indexes again each time
a file changes, including an ignore file above the root
([CLI](cli.md#code-index)), and `selfgraph code hook install`
writes git hooks that index this working tree again after each commit, merge, and checkout
([CLI](cli.md#code-hook-install)). `git reset --hard`, `git stash pop`, and
`git rebase --abort` run none of those hooks, so run `code index` after them. The MCP `index_code` tool runs the same
index on local directories inside the server's working directory or, when the server is started with
`--allow-remote-code`, remote git URLs ([MCP](mcp.md#indexing-code)).

## Code and notes in one store

The git hooks and the MCP server both use the namespace `default` unless told
otherwise, so indexed code and saved notes share one graph. `retrieve` ranks both
together, and code that matches the question's words can push a note out of the
context. Give the code its own namespace in the same store:

```bash
selfgraph --namespace code code hook install      # commits index into "code"
selfgraph install claude                          # notes stay in "default"
selfgraph --namespace code retrieve "who calls parse_config"
```

An agent reads the code graph after `use_namespace("code")` and returns to its notes with
`use_namespace("default")`. Code that was indexed into `default` before stays there. To
retire it, run `code index` on an empty folder, which removes the files it no longer finds.

## Several roots

`roots` can name up to eight directories that form one graph, such as a service
and the library it uses. With more than one root, each path starts with its
root's directory name, as in `api/src/main.py`, so the roots need different names
and must not overlap.

## Limits and exclusions

| Limit | Default | When exceeded |
|-------|---------|---------------|
| `files` | 5000 | The run fails before any write. |
| `file_bytes` | 1 MiB | The file is skipped as `too_large`. |
| `total_bytes` | 50 MiB | The run fails before any write. |
| `entries` | 200,000 directory entries walked | The run fails before any write. |
| `entities` | 200,000 | The run fails before any write. |
| `relations` | 500,000 | The run fails before any write. |

Hidden files and folders, symbolic links, and Windows directory junctions are
never read. Dependency and build folders (`node_modules`, `vendor`, `dist`,
`build`, `coverage`, `venv`, `target`,
`release`, `__pycache__`) are skipped at any depth by default patterns that come
before every other rule, so a `!` pattern such as `!src/build/` keeps a source
folder that has one of these names. Paths matched by a `.gitignore` or
`.selfgraphignore` file in a root or below it, or by the `ignore` option, are not
read either: the last matching pattern wins, `!` keeps a path again, and a file
under an ignored directory cannot be kept again. When a root sits inside a git
repository, the ignore files in each directory from the repository root down to
the root's parent apply too, anchored where they sit, along with the repository's
`.git/info/exclude` and the global excludes file (`core.excludesFile`, else
`$XDG_CONFIG_HOME/git/ignore`, which defaults to `~/.config/git/ignore`), so
indexing a subfolder skips what indexing the repository root would skip. A root
that an ignore rule above it excludes indexes nothing and raises an
`ignored_root` notice. Patterns are matched without backtracking, so
a long line of `*` wildcards costs time linear in the path length.

Tests are indexed like other code, which lets [`tests=True`](#tests-that-reach-a-symbol)
find them. To leave them out, pass patterns such as
`ignore=["tests/", "*_test.go", "*.test.ts"]`, or `--ignore` on the command line.

Some measured runs on a laptop, into a SQLite file:

| Code | First run | Unchanged run | SQLite file |
|------|-----------|---------------|-------------|
| 112 Python files | 36 s | | 127 MB |
| 99 TypeScript files, 18,000 entities, 35,000 relations | 160 s, on a busy machine | 16 s | 129 MB |

The time and the file grow with the number of declarations and calls more than
with the number of files. For a large repository, index the folders you query
with several roots or `ignore`, leave out generated and vendored code, use one
namespace per codebase, and keep later runs incremental: only changed files are
written again.

## Grammars

Parsing uses [tree-sitter](https://tree-sitter.github.io/tree-sitter/) grammars.
Python loads each grammar's compiled wheel from PyPI; TypeScript loads the `.wasm`
file that the same grammar's npm package ships, through `web-tree-sitter`. Both
pin the same versions, so the two SDKs build the same trees and write the same
graph, which a conformance test checks on `tests/fixtures/code`.

| Language | PyPI | npm | Version |
|----------|------|-----|---------|
| runtime | `tree-sitter` 0.25.2 | `web-tree-sitter` 0.25.10 | |
| TypeScript, TSX | `tree-sitter-typescript` | `tree-sitter-typescript` | 0.23.2 |
| JavaScript | `tree-sitter-javascript` | `tree-sitter-javascript` | 0.25.0 |
| Python | `tree-sitter-python` | `tree-sitter-python` | 0.25.0 |
| Java | `tree-sitter-java` | `tree-sitter-java` | 0.23.5 |
| Go | `tree-sitter-go` | `tree-sitter-go` | 0.25.0 |
| Rust | `tree-sitter-rust` | `tree-sitter-rust` | 0.24.0 |
| C | `tree-sitter-c` | `tree-sitter-c` | 0.24.1 |
| C++ | `tree-sitter-cpp` | `tree-sitter-cpp` | 0.23.4 |
| C# | `tree-sitter-c-sharp` | `tree-sitter-c-sharp` | 0.24.0 |
| Kotlin | `tree-sitter-kotlin` | `@tree-sitter-grammars/tree-sitter-kotlin` | 1.1.0 |
| Ruby | `tree-sitter-ruby` | `tree-sitter-ruby` | 0.23.1 |
| PHP | `tree-sitter-php` | `tree-sitter-php` | 0.24.1 |
| Shell | `tree-sitter-bash` | `tree-sitter-bash` | 0.25.1 |
| Lua | `tree-sitter-lua` | `@tree-sitter-grammars/tree-sitter-lua` | 0.4.1 |
| Scala | `tree-sitter-scala` | `tree-sitter-scala` | 0.24.0 |
| Elixir | `tree-sitter-elixir` | `tree-sitter-elixir` | 0.3.5 |
| Solidity | `tree-sitter-solidity` | `tree-sitter-solidity` | 1.2.13 |
| Julia | `tree-sitter-julia` | `tree-sitter-julia` | 0.23.1 |

To add a language, see [Adding a code index language](contributing/adding-a-language.md).

`tree-sitter-php` publishes wheels only, with no source distribution, so
`selfgraph[code]` installs only where a wheel exists for the platform.

### TypeScript install

Install `web-tree-sitter` and the grammar packages for your languages at the
versions above, for example:

```bash
npm install web-tree-sitter@0.25.10 tree-sitter-typescript@0.23.2 tree-sitter-javascript@0.25.0
```

A missing grammar package skips its files as `grammar_missing`, and the result
carries a [`grammar_missing`](errors.md#grammar_missing) warning that names each
such language with its file count and gives the install command.
Resolving
TypeScript and TSX also reads the scope queries the JavaScript grammar package
ships, so install `tree-sitter-javascript` alongside `tree-sitter-typescript`;
without it, TypeScript files are still indexed but fewer of their calls resolve.
Each grammar
package also carries a native Node binding that SelfGraph does not use. The
Elixir and Solidity packages declare the native `tree-sitter` package as a
required peer, which npm then tries to build. If it fails, add this to your
`package.json` so that peer resolves to `web-tree-sitter`:

```json
"overrides": { "tree-sitter": "npm:web-tree-sitter@0.25.10" }
```

To add a language or change resolution, see [code indexing internals](maintainers/code.md).
