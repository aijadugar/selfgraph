# Testing

How to test code that uses SelfGraph: which store to use, how to stand in for
the LLM, and how to keep times out of snapshots. `selfgraph.testing` and
`@hydradb/selfgraph/testing` hold the helpers.

## Use an in-memory SQLite store

`SQLiteStore(":memory:")` is the fast default for tests. Each one is a new,
empty graph that disappears when it closes, so tests need no cleanup and do not
share data. In one run, opening a graph and writing one entity took about 9 ms
on `SQLiteStore(":memory:")` and about 60 ms on `KuzuStore(":memory:")`.

TypeScript's `SQLiteStore` needs Node 22.13 or later. On Node 20, use
`new KuzuStore(":memory:")`.

```python
import asyncio

from selfgraph import SelfGraph, SQLiteStore
from selfgraph.testing import FakeLLM, scrub_times


async def main():
    llm = FakeLLM({"entities": [{"type": "Person", "name": "Ann"}]})
    async with SelfGraph(SQLiteStore(":memory:"), llm=llm) as graph:
        result = await graph.insert.text("Ann joined Acme.")
    print([entity.id for entity in result.entities], len(llm.calls))
    print(scrub_times(result.entities[0])["created_at"])


asyncio.run(main())
```

```typescript
import { SelfGraph, SQLiteStore } from "@hydradb/selfgraph";
import { FakeLLM, scrubTimes } from "@hydradb/selfgraph/testing";

const llm = new FakeLLM({ entities: [{ type: "Person", name: "Ann" }] });
const graph = new SelfGraph(new SQLiteStore(":memory:"), { llm });
const result = await graph.insert.text("Ann joined Acme.");
console.log(scrubTimes(result.entities));
await graph.close();
```

## Replace the LLM

`FakeLLM` is an `LLMClient` that returns prepared replies and never calls a
model. Every output SelfGraph asks a model for has one field, and `FakeLLM`
fills it from the replies you give, keyed by that field:

| Field | Asked for by |
|-------|--------------|
| `entities`, `relations`, `preferences`, `decisions` | The extraction passes, once per pass for each chunk |
| `same` | The `llm` resolver, for a similar name, at most `max_questions` times per candidate ([resolution](resolution.md)) |
| `retired` | The `llm` contradiction judge, once per new relation with a rival |

A field with no reply gets an empty list, so an extraction pass with no reply
finds nothing. `same` has no such default: give it `True` or `False`. Each
reply has the shape of the pass's output, such as
`{"relations": [{"from_entity": "Ann", "type": "WORKS_AT", "to_entity": "Acme"}]}`.
`calls` lists the `system` and `user` prompt of every call, in order.

## Keep times out of snapshots

These result fields hold the wall-clock time of a write, so they differ on
every run:

| Field | Meaning |
|-------|---------|
| `created_at`, `updated_at` | When a record, version, or insert was stored or last written |
| `at`, `until` | When a certification, correction, status change, or timeline event happened; `until` of a diff defaults to now |
| `invalidated_at` | When a relation version stopped being true; the time of the write unless an event time was given |
| `invalidated_known_at`, `retired_at`, `reverted_at`, `deleted_at` | When a retirement, merge undo, or delete was written |
| `certified_at`, `relevance_at` | When a version was certified, or a relevance score stored |
| `now` | The time a decay run used |
| `exported_at` | When `export_facts` wrote the facts |

`scrub_times(result)` (`scrubTimes` in TypeScript) returns the JSON form of a
result, or of lists and mappings of results, with each of these fields that has
a value replaced by `"<time>"`. `WALL_CLOCK_FIELDS` names them. What you stored in
`properties`, `metadata`, and `external_ids` stays as it is.

## Freeze the clock

SelfGraph never hands out the same timestamp twice in a process: when the clock
has not moved since the last write, it adds a microsecond. With a frozen clock,
the second of two tests then gets different times from the first. Call
`reset_clock()` (`resetClock()`) at the start of each test that freezes the
clock, and every run gets the same times.

In TypeScript, freeze `performance` along with `Date`, since timestamps carry
microseconds from it:

```typescript
import { resetClock } from "@hydradb/selfgraph/testing";
import { vi } from "vitest";

vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z"), toFake: ["Date", "performance"] });
resetClock();
```

## Test your own store

`store_contract(factory)` (`storeContract`) runs the checks every built-in store
passes against your store. See [Adding a store](contributing/adding-a-store.md#run-the-store-contract).
