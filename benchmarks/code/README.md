# Call resolution benchmark

This benchmark measures how well `graph.code.index` resolves calls. It compares
the `CALLS` and `CONSTRUCTS` edges SelfGraph's resolver produces with the
targets a reference resolver finds for the same call sites:

| Language | Reference |
|----------|-----------|
| Python | [Jedi](https://github.com/davidhalter/jedi), asked `goto` with imports followed at each callee's name. |
| TypeScript and JavaScript | The TypeScript compiler's type checker, through `ts_reference.mjs`. |
| Go | [scip-go](https://github.com/scip-code/scip-go). |
| Rust | [rust-analyzer](https://github.com/rust-lang/rust-analyzer)'s `scip` command. |
| Java and Kotlin | [scip-java](https://github.com/scip-code/scip-java), through the project's Maven or Gradle build. |
| Scala | The Scala 3 compiler's SemanticDB output, turned into SCIP by scip-java 0.10.4's `index-semanticdb`. |
| C# | [scip-dotnet](https://github.com/sourcegraph/scip-dotnet). |
| C and C++ | [scip-clang](https://github.com/sourcegraph/scip-clang), over a `compile_commands.json`. |
| PHP | [scip-php](https://github.com/davidrjenni/scip-php). |
| Ruby | [scip-ruby](https://github.com/sourcegraph/scip-ruby), with every file read as `# typed: true`. |

Jedi and the checker run in process over the indexer's own parse of the root,
without a graph store. The SCIP indexers run in a pinned Docker image each, and
`scip_reference.py` turns the index they write into the same reference file the
checker writes, with the reader `code index --scip` uses. Nothing else here is
part of the package.

Lua, Julia, Bash, Elixir, and Solidity have no reference here: none has a SCIP
indexer, and no other resolver for them reports the declaration a call reaches
in a form this benchmark can check. Their rows stay empty rather than rest on a
guess.

## Running it

```bash
pip install -e ".[code]" jedi
python benchmarks/code/resolve_accuracy.py src/selfgraph
```

For TypeScript, write the compiler's answers first (it loads `typescript` from
`typescript/node_modules`, so run `npm ci` there once):

```bash
node benchmarks/code/ts_reference.mjs path/to/repo reference.json
python benchmarks/code/resolve_accuracy.py path/to/repo --language typescript --language tsx \
  --language javascript --reference reference.json
```

For any language with a SCIP indexer, index the repository with it, then turn the
index into a reference file. `--prefix` names the measured root relative to the
directory the indexer ran in:

```bash
python benchmarks/code/scip_reference.py path/to/repo/src index.scip reference.json --language go --prefix src
python benchmarks/code/resolve_accuracy.py path/to/repo/src --language go --reference reference.json
```

Each call site the indexer parses is answered with the definition the index
records for the symbol at its callee's name: the last name of `a.b.c(...)`, the
type of `new T(...)`. Only a definition that is a function, method, or type
declared inside the root counts. A call whose callee name is a C or C++ macro
has no target, since no declaration stands for the macro. A call written inside
a macro's arguments, where scip-clang records the references at the macro's
name, takes the reference of the same name recorded there.

To measure the whole pinned corpus in `corpus.json`, cloning each repository at
its commit, run `run_corpus.py`. It needs Jedi, Node, `npm ci` in `typescript/`,
and Docker for the SCIP rows, and prints one markdown table:

```bash
python benchmarks/code/run_corpus.py --self
```

| Flag | Default | Effect |
|------|---------|--------|
| `--corpus` | `corpus.json` | The corpus file: a list of repositories, each with `name`, `url`, `commit`, `root`, `languages`, `reference` (`jedi`, `checker`, or `scip`), and `license`. |
| `--cache` | `~/.cache/selfgraph-code-corpus` | Where repositories are cloned, indexes kept, and reference answers written. |
| `--only` | all | Measure only this repository. Repeat for several. |
| `--self` | off | Also measure this checkout's `src/selfgraph` and `typescript/src`. |
| `--max-files`, `--max-calls`, `--examples` | 400, 400, 20 | As below, per root. Disagreements print on stderr. |
| `--json` | `corpus-results.json` | Where the figures, the date, the commit, and the tool versions are written. |

A `scip` entry also carries an `indexer`: the `image`, pinned by tag and digest,
the shell `command` that writes `/out/index.scip`, and optionally the `platform`
to run it on and the `dir`, relative to the checkout, to run it in. The runner
copies the checkout without its `.git` into `/src` of a new container, runs the
command there, copies the index out to the cache as `<name>-<commit>.scip`, and
removes the container. An index already in the cache is reused, so a run on a
machine that cannot run an image can use an index built elsewhere.

`resolve_accuracy.py` takes these flags:

| Flag | Default | Effect |
|------|---------|--------|
| `--language` | `python` | Language ids to read. Repeat for several. |
| `--reference` | none | A JSON file of reference answers. Without it, Jedi is asked. |
| `--max-files` | 400 | The most files Jedi is asked about, in path order. |
| `--max-calls` | 400 | The most calls per file Jedi is asked about. |
| `--examples` | 20 | Disagreements to print on stderr. |
| `--json` | none | Also write the figures to this file. |

A reference file is a JSON list with one object per call: `file`, `line`,
`column`, `end_line`, and `end_column` locate the call (paths relative to the
root, lines and columns from 1, columns in characters, the end exclusive), and
`target_file`, `target_line`, `target_column`, and `target_name` locate the
declaration it reaches, with `target_file` null when the reference finds none
inside the root.

## What it reports

Each call site is matched to the reference by its file and span. A reference
answer counts only when it is a single function, method, or class inside the
root; calls into the standard library or dependencies have no in-root target and
are left out.

| Figure | Meaning |
|--------|---------|
| `reference_resolved` | Calls the reference resolves to a declaration inside the root. |
| `selfgraph_resolved` | Calls SelfGraph links with a `CALLS` or `CONSTRUCTS` edge. |
| `agree`, `disagree` | Calls both resolve, to the same or to a different declaration. |
| `unverified` | Calls SelfGraph resolves and the reference does not. |
| `precision` | `agree / (agree + disagree)`: correctness where the reference has an answer. |
| `precision_strict` | `agree / selfgraph_resolved`: counts every unverified call as wrong. |
| `recall` | `agree / reference_resolved`. |
| `edge_precision`, `edge_recall` | The same over distinct caller and target pairs instead of call sites. |
| `honest_rate` | Resolved calls among those whose last name matches a declaration in the root. |

Overload signatures and the body they belong to count as one target, since the
checker names the matching signature and SelfGraph the body. A `new` expression
counts as reaching the class it names, even when that class inherits its
constructor, and a constructor counts as the class it belongs to, since one
reference names the constructor where another names the class.

## Results

Measured on 2026-12-05 with `run_corpus.py --self`, the pinned grammars, and the
resolver as of this commit. The references were Jedi 0.20.1, TypeScript 5.9.3,
scip-go 0.2.10, rust-analyzer 1.100.1, scip-java 0.14.1 (Java and Kotlin, through
Maven and Gradle 9), the Scala 3.3.8 compiler with scip-java 0.10.4, scip-dotnet
0.2.16 on the .NET 10.0.100 SDK, scip-clang 0.4.3, scip-php at `71a5b11` on
Composer 2.8.12, and scip-ruby 0.5.1, each in the image `corpus.json` pins. The
Ruby indexes were built with the arm64 macOS build of scip-ruby 0.5.1, since its
linux/amd64 image does not run under emulation on an arm64 host; the corpus
entry still names the image. The Go rows were measured again on 2026-12-27,
with scip-go 0.2.10 built from source instead of its image.

The outside repositories are those in `corpus.json`, chosen for varied styles: a
web framework built from mixins and decorators (sanic), an async HTTP client and
server (aiohttp), a CLI library (typer), a terminal renderer (rich), a schema
validator (zod), a web framework (hono), a functional utility library (fp-ts),
two HTTP routers and a CLI library (chi, mux, cobra), a byte buffer crate, a JSON
crate, and a version parser (bytes, serde_json, semver), an HTML parser (jsoup),
a code formatter (ktfmt), an XML library (scala-xml), a Markdown parser
(markdig), the Lua interpreter, a key-value store, and a C++ CLI library (lua,
leveldb, CLI11), a logger (monolog), and a web server interface and a CLI
toolkit (rack, thor). This repository's own roots are the ones the resolver was
developed against, so the outside rows are the fairer guide.

| Root | Reference | Files | Reference resolved | Precision | Strict precision | Recall | Edge recall |
|---|---|---|---|---|---|---|---|
| `src/selfgraph` (this repository) | Jedi | 73 | 3,751 | 100.0% | 99.5% | 99.7% | 99.7% |
| `typescript/src` (this repository) | checker | 78 | 6,477 | 100.0% | 99.8% | 98.8% | 98.4% |
| [requests](https://github.com/psf/requests) `src/requests` at `3c7baaa` | Jedi | 19 | 273 | 100.0% | 93.8% | 100.0% | 100.0% |
| [sanic](https://github.com/sanic-org/sanic) `sanic` at `5ffc7b3` | Jedi | 132 | 1,107 | 100.0% | 98.2% | 93.9% | 93.7% |
| [aiohttp](https://github.com/aio-libs/aiohttp) `aiohttp` at `472d043` | Jedi | 52 | 1,580 | 100.0% | 97.8% | 95.6% | 95.5% |
| [typer](https://github.com/fastapi/typer) `typer` at `ee53314` | Jedi | 34 | 867 | 100.0% | 97.6% | 97.9% | 97.3% |
| [rich](https://github.com/Textualize/rich) `rich` at `3a109cc` | Jedi | 100 | 2,086 | 100.0% | 86.4% | 96.8% | 96.2% |
| [ky](https://github.com/sindresorhus/ky) at `3541888` | checker | 98 | 1,733 | 100.0% | 100.0% | 96.6% | 98.6% |
| [zod](https://github.com/colinhacks/zod) `packages/zod/src` at `9758cb6` | checker | 333 | 7,811 | 100.0% | 98.1% | 94.3% | 92.5% |
| [hono](https://github.com/honojs/hono) `src` at `717dc17` | checker | 314 | 7,823 | 100.0% | 91.5% | 95.1% | 93.2% |
| [fp-ts](https://github.com/gcanti/fp-ts) `src` at `c0a6472` | checker | 123 | 2,367 | 100.0% | 80.6% | 99.8% | 99.8% |
| [chi](https://github.com/go-chi/chi) at `c64ed7d` | scip-go | 90 | 1,390 | 100.0% | 100.0% | 98.6% | 99.0% |
| [cobra](https://github.com/spf13/cobra) at `adbc881` | scip-go | 36 | 2,649 | 100.0% | 100.0% | 99.2% | 99.4% |
| [mux](https://github.com/gorilla/mux) at `db9d1d0` | scip-go | 17 | 1,296 | 100.0% | 100.0% | 79.8% | 90.8% |
| [bytes](https://github.com/tokio-rs/bytes) at `67edc2b` | rust-analyzer | 35 | 1,172 | 100.0% | 95.1% | 78.8% | 79.4% |
| [serde_json](https://github.com/serde-rs/json) at `f51fa15` | rust-analyzer | 72 | 1,307 | 100.0% | 86.7% | 83.6% | 83.0% |
| [semver](https://github.com/dtolnay/semver) at `280ebcb` | rust-analyzer | 19 | 423 | 100.0% | 100.0% | 50.8% | 67.5% |
| [jsoup](https://github.com/jhy/jsoup) `src` at `d90d575` | scip-java | 216 | 23,024 | 100.0% | 99.9% | 95.0% | 96.2% |
| [ktfmt](https://github.com/facebook/ktfmt) `core/src` at `086acff` | scip-java | 85 | 2,197 | 99.9% | 99.1% | 85.9% | 88.3% |
| [scala-xml](https://github.com/scala/scala-xml) at `f43cf88` | scip-java | 112 | 1,352 | 99.9% | 91.5% | 89.2% | 89.7% |
| [markdig](https://github.com/xoofx/markdig) `src/Markdig` at `743e6f7` | scip-dotnet | 333 | 3,228 | 99.2% | 97.1% | 90.1% | 91.0% |
| [lua](https://github.com/lua/lua) at `84f4a37` | scip-clang | 68 | 3,258 | 100.0% | 86.7% | 100.0% | 100.0% |
| [leveldb](https://github.com/google/leveldb) at `2946558` | scip-clang | 133 | 1,912 | 100.0% | 95.4% | 94.7% | 94.1% |
| [CLI11](https://github.com/CLIUtils/CLI11) at `e008147` | scip-clang | 112 | 1,530 | 99.8% | 88.8% | 66.6% | 70.8% |
| [monolog](https://github.com/Seldaek/monolog) at `6d4cf3a` | scip-php | 229 | 2,605 | 100.0% | 70.4% | 98.0% | 97.8% |
| [rack](https://github.com/rack/rack) at `2e175f4` | scip-ruby | 95 | 3,306 | 100.0% | 94.3% | 97.7% | 95.9% |
| [thor](https://github.com/rails/thor) at `7028654` | scip-ruby | 80 | 1,517 | 98.0% | 97.6% | 90.1% | 91.3% |

No Python or TypeScript root disagrees with its reference. Their unverified calls are almost all aliases the reference does not follow, such
as `from ._types import is_prepared as _is_prepared` in requests,
`c = _ids._canonical_id` here, or `export const isNonEmpty = NEA.isNonEmpty` in
fp-ts, and receivers whose declared type is a protocol or interface while the
reference sees no in-root target. The calls SelfGraph leaves unresolved go
through parameters whose type comes only from context, such as the `c` in
`app.get('/', (c) => c.req.header())`, through parameters with no annotation,
through destructured names (`const { status } = ...`), through a variable whose
type the reference narrows by `isinstance` or by the order of its assignments,
through classes built by a function call such as a mixin, through a name a
module binds differently on each branch of a conditional import, or through
decorators and protocols that only type inference across call sites would
settle. A variable or attribute with a declared type resolves through that type
whatever is assigned to it later, and one whose assignments disagree with no
declared type stays a call site.

The other languages, by their main causes of missed and wrong calls:

- Go: calls chained on a value built inline (`new(Route).Host(...).Path(...)`)
  or held in a struct literal's field stay unresolved, which is most of mux.
- Rust: helpers a test reaches through `mod util;` in `tests/`, calls through a
  trait path or a `From` impl (`de::Error::invalid_type`, `BytesMut::from`),
  turbofish calls (`parse::<VersionReq>()`), and names a `match` arm binds stay
  unresolved. Most unverified calls are `Err(...)`, which resolves to an
  associated `type Err` in the same file.
- Java: calls through the element type of a collection (`els.get(0).text()` on
  an `ArrayList<Element>` subclass) and through lambda parameters stay
  unresolved. Overloads that the argument count cannot tell apart stay call
  sites when another type declares one of the same count; in the 3
  disagreements scip-java names the class or the inner call instead of the
  method called.
- Kotlin: properties with only a getter, whose type is inferred, and calls whose
  receiver comes from a `context(...)` parameter stay unresolved; the 2
  disagreements are a member and a top-level function of one name that only
  argument types tell apart.
- Scala: tree-sitter-scala does not parse XML literals, so the test files that
  use them parse with errors; the one disagreement is in such a file, and the
  Python and TypeScript builds of the grammar recover from those errors
  differently, so 10 of their calls resolve differently in the two SDKs.
- C#: calls through generic type arguments (`renderer.Write("<div")` returning
  `T`) stay unresolved. Of the 23 disagreements, 14 are renderer classes of one
  name in three namespaces where scip-dotnet names the `Html` one despite the
  file's `using`, 6 are `Write` overloads that only argument types tell apart,
  and 3 are protected members called on a base-typed value, which C# binds to
  the base declaration.
- C: every call scip-clang resolves is resolved; the unverified calls are in code
  the preprocessor drops, such as `lua_assert(...)` arguments.
- C++: calls on a value returned through a pointer or a chained builder
  (`app.add_option(...)->required()`) and on elements of a container
  (`children_[i].Seek(...)`) stay unresolved, which is most of CLI11's misses.
- PHP: most unverified calls are on locals scip-php does not type, and methods
  reached through an interface-typed property (`$this->formatter->formatBatch`)
  stay unresolved.
- Ruby: a helper several spec files define at the top level (`action` in thor's
  specs) resolves to the one in the calling file where scip-ruby names another,
  and DSL methods called in a class body (`desc`, `method_option`) or on a class
  held in a variable stay unresolved.

Lua, Julia, Shell, Elixir, and Solidity have no row: none has a reference, as
the start of this page explains.
