# Adding a store

A store translates graph primitives to one engine. The SDK owns merge,
versioning, ids, and validation, so a store holds no business logic
([AGENTS.md](../../AGENTS.md#architecture-invariant)).

## Implement the primitives

- Python: implement every method of `GraphPrimitives` and `GraphStore` in
  [`protocols.py`](../../src/selfgraph/protocols.py), in `src/selfgraph/stores/<name>.py`.
  Reuse the Cypher primitives in `stores/_cypher.py` for an openCypher engine, or
  the document rows in `stores/_docrows.py` for a store that keeps JSON documents.
- TypeScript: implement the same `GraphStore` in
  [`protocols.ts`](../../typescript/src/protocols.ts), in `typescript/src/stores/<name>.ts`.
- Store node and edge properties as given and return them as given. A store may
  add an `ns` key. Edges carry `id`, `revision`, and `is_current`; one version
  per id is current.
- `transaction()` commits on a clean exit. An auto-commit engine may run the
  writes as they come, like Kuzu and HydraDB.
- Raise failures as `StoreError` with a code, and never put a password or token
  in a message.
- After `close()`, every call raises `StoreError` with code `store_closed`, not a
  driver error. A store in this repository reuses `STORE_CLOSED_MESSAGE` from `errors.py` and `errors.ts` for the
  message; the tests compare it word for word. A second `close()` does nothing.

`tests/test_store_protocol.py` checks that every built-in store has each method
and that both SDKs require the same ones.

## Run the store contract

The contract runs the same cases every built-in store passes. Hand it a function
that makes a fresh store; each case opens one, writes in its own namespace, and
closes it.

```python
import pytest
from selfgraph.testing import store_contract

from mystore import MyStore

CASES = store_contract(lambda: MyStore("bolt://localhost:7687"))


@pytest.mark.parametrize("name", list(CASES))
def test_my_store_meets_the_store_contract(name):
    CASES[name]()
```

```ts
import { storeContract } from "@hydradb/selfgraph/testing";
import { it } from "vitest";
import { MyStore } from "./myStore.js";

for (const [name, check] of Object.entries(storeContract(() => new MyStore()))) it(name, check);
```

In this repository `tests/test_store_contract.py` and
`typescript/test/storeContract.test.ts` run it on the store selected with
`SELFGRAPH_TEST_STORES`, so `make test-store STORE=<name>` covers a new store once
the test helpers can open it.

## Wire it in

1. Export it from `src/selfgraph/stores/__init__.py` and `typescript/src/index.ts`.
2. Add its name to `STORES` in `runtime.py` and `runtime.ts` and build it there,
   so `--store`, `SELFGRAPH_STORE`, and the MCP server reach it.
3. Put its driver in an extra in `pyproject.toml` and an optional dependency in
   `typescript/package.json`, never in the core.
4. Open it in `make_store` in `tests/helpers.py` and add it to `STORE_SPECS` in
   `typescript/test/helpers.ts`. Tests never wipe a store: each one writes to its
   own namespace (`unique_ns`, `uniqueNs`), and `conftest.py` closes the stores a
   test opened. In `tests/helpers.py`, set what the store can do in the capability
   flags, such as `RAW_CYPHER`, `AUTO_COMMIT`, and `ONE_PROCESS` (one process per
   file). Shared tests read those flags; only a test of one store's own code names
   the store.
5. Document it in [Backends](../backends.md) and the extra in [Install](../install.md).
6. Add it to the conformance test, which runs the same steps in both SDKs and
   compares the results: build it in `STORES` in
   `typescript/test/conformance/py_side.py` and in `conformanceStore` in
   `typescript/test/conformance/ts_side.ts`, both on the same graph. Each SDK
   writes its own namespace and then reads both, from separate processes, so the
   store needs a server or a file that both processes can open.
7. Ask a maintainer to add it to the backend jobs in CI.
