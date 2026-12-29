# Adding a code index language

Both SDKs read the same language table and queries, so one change parses a
language in Python and TypeScript alike. A language needs a tree-sitter grammar
published at one version on both PyPI and npm; without one it stays recognized
but skipped with `no_grammar`, like Swift ([Languages](../code.md#languages)).
`python scripts/check_grammars.py <id>` looks the grammar up on both registries,
checks that the npm package ships its `.wasm` file, and compares the pins below.

## The language table

Add an entry to `src/selfgraph/code/languages.json`, copying a close language:

- `id`, `name`, and `extensions` (lowercase, with the dot).
- `grammar`: the PyPI package, its module and language function, the npm package,
  its `.wasm` file, and the one `version` both registries publish.
- `declarations`: grammar node types mapped to the kinds in `types`, such as
  `"function_declaration": "function"`.
- `calls` and `imports`: the node types that call and import, and the steps that
  read the callee or module from them.
- `resolve`: how calls and imports find their target, such as module `suffixes`,
  `initializers` for constructors, and the `queries` it reads. Module paths join
  with `modules.separator`, or `/` when it is not set.
- `exports`: the names or modifiers that make a function
  [exported](../code.md#what-counts-as-exported), unless every one is.

A language that reuses another's tables names it with `"tables"`, as `tsx` does.

## Queries

Put a query file in `src/selfgraph/code/queries/<id>.scm` when the table cannot
express a rule. Python loads it by name; TypeScript imports it in
`typescript/src/code/queries.ts`, so add the import and the `QUERIES` key there.

A grammar that ships a `locals.scm` names it in `resolve.queries` as
`<id>/locals.scm`. For one that ships none, write the scopes, local names, and
imports in your own file. This is the core of `queries/go.scm`:

```text
[(source_file) (function_declaration) (method_declaration) (block)] @local.scope

(parameter_declaration name: (identifier) @local.definition type: (_) @local.type)
(short_var_declaration left: (expression_list . (identifier) @local.definition)
  right: (expression_list . (_) @local.value))

(import_spec name: (package_identifier)? @local.definition.import path: (_) @import.module)
```

The resolver reads these captures:

- `@local.scope`: a node whose names are not seen outside it.
- `@local.definition`: a local name. `@local.type` is its declared type and
  `@local.value` the value it is set to, so a call on it resolves to a member of
  that type.
- `@import.module`: the module an import names. `@local.definition.import` is the
  local name it binds, `@import.name` one member it takes, and `@import.star` marks
  an import of every member.

Then list the file in `resolve.queries` (`"queries": ["go"]`).

## Grammar pins

Pin the grammar in the `code` extra in `pyproject.toml` and in
`peerDependencies` and `peerDependenciesMeta` (optional) in
`typescript/package.json`, at the version in the table.
`tests/test_code_ignore.py` checks that the table, the `code` extra, and the
`peerDependencies` and `devDependencies` of `typescript/package.json` name the same
version, and `typescript/test/codeIgnore.test.ts` that every npm package matches
its PyPI name.

## Fixtures and tests

1. Add a small project file under `tests/fixtures/code/<language>/` with a
   declaration of each kind the language declares, an import, and a call.
2. List the ids it must produce in `BY_LANGUAGE` in `tests/test_code.py` and in
   `typescript/test/code.test.ts`; both suites skip a language whose grammar is
   not installed.
3. Add resolution cases to `tests/test_code_resolve.py` and
   `typescript/test/codeResolve.test.ts` when the language resolves imports or calls.
4. Add the row to the table in [Code](../code.md#languages).
5. Update the counts that grow with the table and the fixture: the 23 languages in
   `typescript/test/codeIgnore.test.ts`, and the 204 entities and 19 languages of
   the code fixture in `typescript/test/conformanceCode.test.ts`.

Run `make test`, then the code suites with the `code` extra installed:
`python -m pytest tests/test_code*.py` and `npx vitest run test/code*.test.ts` in
`typescript/`.

To compare the two SDKs on code of your own, run
`python scripts/probes/code_parity.py <folder>`. It indexes the folder with both
and prints every entity and relation only one of them wrote.
