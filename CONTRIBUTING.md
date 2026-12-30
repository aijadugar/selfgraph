# Contributing to SelfGraph

We use an issue-first flow, so that we can review each change. Read this page
before you open a pull request (PR).

Talk to us on [Discord](https://discord.gg/HcBKJHXmnu). Each PR gets one
thread in `#pr-discussion`; keep all discussion of a change there and in the PR,
including asking for a review or for a PR to be closed.

## The flow

```
open an issue  ->  issue /approved  ->  open a PR  ->  review & merge
   (anyone)         (maintainer)          (you)
```

1. Open an issue. Describe the bug or the change. Anyone can open an issue and discuss it.
2. Wait until a maintainer approves the issue with `/approved`.
3. Open a PR that links the approved issue with `Closes #123`.

Do not open a public issue for a vulnerability. Report it privately on the
[Security tab](https://github.com/hydra-db/selfgraph/security/advisories/new), as
the [security policy](https://github.com/hydra-db/selfgraph/security/policy) describes.

Only the issue author or a person assigned to the issue can open the PR for it.
To work on an issue that another person opened, comment on the issue and ask a
maintainer to assign it to you.

An assignment ends 7 days after it is made when no open PR links the issue.
The issue is then free again. `/take` does not work in this repository: ask on
the issue again and a maintainer will `/assign` you.

Issues and PRs that wait on their author close on their own:

- An issue where a maintainer replied last is marked stale after 14 days and closed 7 days later. Approved issues and issues with an open PR are not closed.
- A PR with changes requested and no push since is marked stale after 5 days and closed 2 days later.
- A PR with merge conflicts and no activity is marked stale after 7 days and closed 7 days later.
- A closed issue or PR with no activity for 30 days is locked.

A maintainer is a person in the `maintainers` list of
[`.github/vouched.json`](.github/vouched.json), or a person with write access
to this repository.

## Pull request rules

- Link an approved issue with `Closes #N`. You must be the issue author or an assignee. If not, a bot closes the PR. To be assigned, ask on the issue; a maintainer assigns it with `/assign @user` (up to 10 assigned issues per person).
- Keep a maximum of 10 open PRs. If you open more, a bot closes your newest PR. Get an earlier PR merged or closed first. To ask, post in `#pr-discussion` on Discord.
- Keep each PR small and change only what the issue asks for. If a PR is large or has unrelated changes, we ask you to split it.
- A PR over 1,000 changed lines (additions plus deletions, lockfiles and the recorded API excluded) is not reviewed. Split it into stacked PRs: open the first against `main`, base each next one on the previous branch, and give the order in each description ("1/3", "2/3").
- If your PR has a breaking change, describe it in the PR.
- Raise every new error with a code and a hint, the same on the API, CLI, and MCP in both SDKs, and never show a password or token in it. [`AGENTS.md`](AGENTS.md) has the details.
- Write the description with the PR template: a Summary of two or three nonempty lines, at most 400 characters, then one collapsed "Implementation details" block with Decisions, Validation, Limits, Linked issue, AI Assistance, Checklist, and Breaking changes. Write `None.` where a section does not apply. The gate check fails an external contributor's PR that does not follow it. Maintainers are exempt.
- Fill in the "AI Assistance" section of the PR template. Do not remove it. If the section is missing, the gate check fails. You are responsible for each line that you submit.

## Build and test

| Command | What it does |
|---------|--------------|
| `make dev` | Creates a virtual environment in `.venv` when there is none, installs the Python package there in editable mode with the dev and store extras, and runs `npm ci` in `typescript/`. |
| `make test` | Runs the Python suite and the TypeScript suite on embedded SQLite, with the conformance tests. The fast local default. |
| `make test-store STORE=kuzu` | Runs both suites on one store: `kuzu`, `ladybug`, `sqlite`, `neo4j`, `memgraph`, `falkordb`, or `hydradb`. A server store reads its address from the variables in [`AGENTS.md`](AGENTS.md). |
| `make ci` | Runs what CI runs: the pre-commit hooks, the TypeScript build, both suites and the conformance test on Kuzu, and the probes. |
| `make docs` | Runs the tests that check the docs, the examples, and the code blocks in them. |

The targets use `.venv/bin/python` when it exists, else `python3`. Set `PYTHON=` to pick
another interpreter, such as `make test PYTHON=python3.13`. Debian, Ubuntu, Arch, and
Homebrew refuse `pip install` into their own Python, so keep the `.venv` that `make dev`
creates, or activate your own environment and pass its interpreter.

Run one test file or one test while you work. Name the store, or the Python suite uses
embedded SQLite:

```bash
SELFGRAPH_TEST_STORE=kuzu .venv/bin/python -m pytest tests/test_entities.py -k merge
cd typescript && SELFGRAPH_TEST_STORES=kuzu npx vitest run test/entityMerge.test.ts -t "unmerge"
```

Each vitest run builds `typescript/dist` first. Set `SELFGRAPH_TEST_PREBUILT=1` to skip
that build when `dist` is already current. The conformance tests in `typescript/` skip
unless `SELFGRAPH_PY` names a Python that has this checkout installed; vitest prints a
line when it is not set. Vitest retries a failed test twice and prints
`passed only on a retry` for each test that passed only then; treat it as flaky.
[`AGENTS.md`](AGENTS.md) covers the architecture and the conventions every change
must follow. To add a backend or a code index language, read
[Adding a store](docs/contributing/adding-a-store.md) or
[Adding a language](docs/contributing/adding-a-language.md).

A change a user must act on, such as a renamed option or a changed default, gets
a line in [`CHANGELOG.md`](CHANGELOG.md) under Unreleased, and a before and after
in [Upgrading](docs/upgrading.md). The PR gate asks for the changelog line when
"Breaking changes" in the description is not `None.`.

## Before you push

Most review rounds are spent on mechanical misses. Catch them yourself first.
Run `pre-commit install` once after `make dev`. Run it again if you installed the hooks
before the push hooks existed. A commit runs ruff, zizmor, the PR gate tests, pyright,
Biome, `tsc`, and the docs site build, each only when its files change. A push runs the
static part of the precheck, the TypeScript build, and the probes. The CI `lint` job runs
the commit hooks on every file. The Python hooks use `SELFGRAPH_PY`, then
`.venv/bin/python`, then `python3`.

1. Run the precheck: `make precheck`, which fetches `main` from this repository first,
   or `python scripts/precheck.py --base <ref>`. A base ref that does not exist stops it.
   It checks committed, staged, and untracked files. It flags banned comments, em dashes,
   BOMs, a bare `SelfGraphError` with no code or a `code=` that `ErrorCode` lacks, a new
   core dependency in `pyproject.toml` or `typescript/package.json`, a half-updated
   conformance pair, a PR over 1,000 changed lines, a branch that no longer merges, and a
   changed test that does not pass on the branch or already passes on main. The static
   checks need only the standard library (reading `pyproject.toml` needs Python 3.11 or
   later; on 3.10 that check reports itself as not checked). The test check runs the
   changed tests on embedded Kuzu: pytest and the `kuzu` extra (`make dev`) for Python
   tests, and `typescript/node_modules` (`npm ci`) for TypeScript tests; it fails when
   either cannot run. Pass `--python` to pick the interpreter. A maintainer can allow a
   new core dependency with the `deps-ok` label, a changed test that does not guard the
   fix with `tests-ok`, and a PR over 1,000 lines with `size-ok`. The CI job
   `review-precheck` runs the same script.
2. Run the probes for the area you changed: `make probes`, or one at a time under
   `scripts/probes/`. Each runs on Kuzu with no network. Use `parity_table.py` for a
   Python or TypeScript change, `plan_apply.py` for maintenance or the contradiction
   judge, `secret_echo.py` for store or connection code, and `unmerge_order.py` for
   resolution and merges.
3. If you change anything under `.github/`, run
   `pre-commit run zizmor --all-files`.
   The CI `lint` job runs the same. Every PR also gets a dependency review that fails
   on a new dependency with a high or critical advisory, and `area:` labels from
   `.github/labeler.yml`.

### Docs

Tests check the code blocks in `README.md`, `docs/`, and `skill/` (`make docs` runs them):

- A `python` block runs on its own only when it contains `asyncio.run(` or
  `with SyncSelfGraph(` and names no server store; every other Python block is compiled
  and checked for undefined names, with `graph` predeclared. `EXPECTED` in
  `tests/test_docs_snippets.py` holds the output a block must print, keyed by page and
  heading anchor.
- Label TypeScript blocks `ts`. They are type-checked against `typescript/src`, with
  `graph` predeclared unless the block makes its own. `ts` blocks in
  `typescript/README.md` and `docs/tutorial/index.md` must also run as plain
  JavaScript, so leave out type annotations there.
- The scripts in `examples/`, `typescript/examples/`, and `skill/examples/` run in the
  tests, except those that need an LLM. Keep them on SQLite.

### Checklist

- New tests must fail on main; assert the new behaviour or stored state, not just that a call raises.
- Reuse existing helpers; grep for the literal, regex, or Cypher before you write a new function.
- No dead, defensive, backward-compatibility, legacy-data, or migration code. The one exception is the old name of a renamed public name, kept as an alias and listed in [deprecated names](docs/upgrading.md#deprecated-names).
- One-line doxygen docstrings only; give the TypeScript side the same `@return`; no narration comments, em dashes, or BOMs.
- A change to an exported name or a public signature updates the recorded API: run `python scripts/api_surface.py`, and `UPDATE_API_RECORD=1 npx vitest run test/apiSurface.test.ts` in `typescript/`. CI fails when the record and the code differ.
- A result field covered by `scripts/gen_spec.py` needs a `Field(description=...)` in Python; run `python scripts/gen_spec.py` to write the TypeScript JSDoc from it. A new MCP tool option needs a line in `src/selfgraph/mcp/spec.py`, which the same script copies to TypeScript.
- Change Python and TypeScript together (results, ids, encoding, error text, warning codes, flags, MCP shapes); any change to parsing, validation, error text, or ordering needs a case in both `py_side.py` and `ts_side.ts`.
- Fix every sibling path: node and edge, single and batch, every store, scalar and nested, explicit and generated ids, API and CLI and MCP.
- Key by owner and name, not the surface form; scope synonyms and certification to the owner; handle keys with `\0`, `:`, and `"`.
- Removal (unmerge or delete) must keep what another merge or a direct statement still backs, and must not depend on order.
- Never let a credential reach an error message, a driver message, or the exception chain.
- Build the result from what was stored, not from the plan; a destructive step must not run before a write that can still fail.
