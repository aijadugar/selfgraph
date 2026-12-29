# Code indexing internals

How the indexer works and how to add a language. See [code](../code.md) for its behavior.

The language tables live in `src/selfgraph/code/languages.json`, which the
Python package loads and the TypeScript build bundles. For each language it
names the grammar packages, the node types that declare something and the kind
each declares, the node types that are calls, how to read a module name out of
each import, and the `resolve` entry. Change a grammar version there, in
`pyproject.toml`, and in `typescript/package.json` together, and run the
conformance test.

A run has the same steps in both SDKs:

1. Walk the roots (`_files.py`, `files.ts`) and parse each file (`_parse.py`,
   `parse.ts`) into a `ProjectModel` (`_model.py`, `model.ts`): per file its
   declarations with their parent and owner type, its module references, its
   call sites with the callee as written and the caller, and the scopes and
   bindings its resolution queries capture. The walk also collects each root's
   project files, which `_projects.py` and `projects.ts` turn into the paths a
   package name or alias stands for. Python parses in a thread pool of up
   to four workers.
2. Give every file, declaration, module, and call site its id (`assign_ids` in
   `_facts.py`, `facts.ts`).
3. Call `resolve(project)` (`_resolve.py`, `resolve.ts`), which returns
   `ResolvedEdge`s: a source id, the two entity ids, a relation type, a span, a
   quote, and how it was resolved. With `scip`, `settle` (`_scip_links.py`,
   `scipLinks.ts`) then replaces the call edges that the indexes read by
   `_scip.py` (`scip.ts`) decide.
4. Turn each file and its edges into facts (`file_facts`) and write the files
   whose digest changed (`_index.py`, `index.ts`). An edge counts toward the
   digest of the file whose source id it names, so a file is written again when
   an edge it states changes.

Resolution is declarative. Each language's `resolve` entry lists the tree-sitter
queries it runs: a grammar package's own `locals.scm` or `tags.scm`, written
`"javascript/locals.scm"` and read from the installed package, and the
repository's queries in `src/selfgraph/code/queries/<name>.scm`, which both SDKs
load. The resolver reads these captures:

| Capture | Meaning |
|---------|---------|
| `@local.scope` | A node that opens a scope. |
| `@local.definition` | A name bound in the innermost scope, with `@local.type` for its declared type, `@local.elems` for the element type of a variadic parameter, and `@local.value` for the expression it holds. `.field` binds an attribute of the enclosing class, `.loop` an element of `@local.value`, `.enter` what a context manager yields. |
| `@local.bound` | A generic type parameter, with `@local.type` for a trait that bounds it. |
| `@local.package` | The package a file declares. |
| `@local.params` | A function's parameter list, with the function as `@local.owner`. |
| `@import.module` | An import's module, with `@import.prefix` for the path a nested import list sits under, `@import.name` for the member it imports, `@local.definition.import` or `@import.default` for the local name, `@import.star` for a wildcard, `@import.global` for a C# `global using`, and `@import.reexport` on a statement that re-exports. `@import.path` stands for `@import.module` when the path is the node's repeated `path` children. |
| `@local.base` | A base type of the enclosing class, or of `@local.owner`. The grammars' own `@reference.class`, `@reference.implementation`, and `@reference.interface` captures on nodes that are not calls count too. |
| `@local.return`, `@local.result` | A function's declared return type, with the function as `@local.owner`, and a returned expression. |
| `@export.default`, `@export.table` | The name a JavaScript module exports as default, and the table a Lua module returns. |

The rest of the entry is data:

| Key | Says |
|-----|------|
| `self`, `super`, `split` | The receiver words and the callee separators |
| `implicit`, `implicit_fields` | Whether a call without a receiver reaches the class's members, and a bare name its fields |
| `private_class_scope` | Whether methods see class-level names |
| `package`, `package_vars` | The package scope, and whether it shares top-level variables |
| `structural` | That types satisfy interfaces by their methods, compared in `_go.py` and `go.ts`, with the predeclared types and the system and machine names Go reads in file names |
| `traits` | Whether generic bounds and impls type receivers |
| `shadows` | Whether a `let` shadows an earlier one |
| `overloads` | Whether argument counts pick overloads |
| `extensions` | Whether extension functions resolve on receivers |
| `enclosing` | Whether enclosing namespaces are visible |
| `companions` | Whether a class and an object of one name share members |
| `linearized` | Whether later bases win |
| `constructors` | Constructor members |
| `initializers`, `named_initializers` | The methods [impact](../code.md#impact) treats as constructors, and whether one named after its class counts |
| `modules` | How an import maps to files: `separator`, `suffixes`, `search`, `relative` dots, `directory` packages, `anchors` such as `crate`, a major `version` suffix to skip, and project `configs` |

These sit outside `resolve`:

| Key | Says |
|-----|------|
| `arguments` | The argument list and trailing lambda nodes a call counts |
| `within`, on a declaration entry | The parent node types a node must have, nearest first, to declare something |
| `prefix`, on a call entry | The unary node a callee unwraps |
| `stubs` | The decorators that mark a signature-only declaration |
| `exports` | What [counts as exported](../code.md#what-counts-as-exported), as patterns: `entry` for names the language runs itself, `names` for exported names, `upper` for names that start with an uppercase letter, `needs` and `hides` for modifiers that export or hide, and `local` for ones that hide a function outside a type. `list` names a Python-style export list, and `statements` reads JavaScript export statements. Without it everything is exported |
| `branches` | Keep only the first branch of each `#if` block |

The top-level `tests` entry holds the path pattern, and the declaration name
pattern per language, that [`tests`](../code.md#tests-that-reach-a-symbol) reads.
Both SDKs compile them, so use only syntax that Python and JavaScript share.

Each SDK has one generic resolver over these captures and keys, so a language gains
resolution by adding queries and data. It must be deterministic, identical in both SDKs,
and never pick a target by a name's spelling.

The tests are `tests/test_code*.py` and `typescript/test/code*.test.ts`, on the
sources in `tests/fixtures/code` and `tests/fixtures/code-resolve`. The `code`
and `code_resolve` conformance cases index those folders with both SDKs and
compare the graphs. Run the benchmark before and after a resolver change: it
should not add a disagreement, and the examples it prints show which calls to
look at.
