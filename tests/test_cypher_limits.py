import asyncio
import time

import pytest
from helpers import FULL_CYPHER, fresh_graph, make_store, rows_cypher, run, skip_without_cypher

from selfgraph import SelfGraph, StoreError, ValidationError

pytestmark = skip_without_cypher

SLOW = "UNWIND range(1,1000) AS a UNWIND range(1,1000) AS b UNWIND range(1,1000) AS c RETURN sum(a*b+c) AS n"
MEDIUM = "UNWIND range(1,1000) AS a UNWIND range(1,1000) AS b RETURN sum(a*b) AS n"


@pytest.mark.skipif(not FULL_CYPHER, reason="needs a slow query and a per-query timeout")
def test_slow_query_hits_timeout_and_frees_the_store():
    g = fresh_graph("cypher-timeout")

    async def main():
        await g.entities.create("Ada", "Person")

        async def listed():
            await asyncio.sleep(0.1)
            return await g.entities.list(limit=1), time.perf_counter()

        start = time.perf_counter()
        slow, (page, served) = await asyncio.gather(g.run_cypher(SLOW, timeout=0.3), listed(), return_exceptions=True)
        with pytest.raises(StoreError) as again:
            await g.run_cypher(SLOW, timeout=0.001)
        rows = (await g.store.run_cypher(MEDIUM)).rows
        return slow, page, served - start, again.value, rows

    slow, page, waited, again, rows = run(main())
    assert (slow.code, slow.field) == ("cypher_run_limit", "timeout")
    assert str(slow) == "run_cypher stopped the query at its timeout of 0.3 seconds"
    assert [e.name for e in page.items] == ["Ada"]
    assert waited < 5
    assert (again.code, again.field) == ("cypher_run_limit", "timeout")
    assert rows[0]["n"] == 250500250000


def test_row_cap_raises_and_defaults_to_the_graph_option():
    g = fresh_graph("cypher-rows", cypher_max_rows=10)
    ten, eleven = rows_cypher(g, 10), rows_cypher(g, 11)

    async def main():
        fits = await g.run_cypher(*ten)
        with pytest.raises(StoreError) as over:
            await g.run_cypher(*eleven)
        raised = await g.run_cypher(*eleven, max_rows=11, timeout=1e300)
        return fits, over.value, raised

    fits, over, raised = run(main())
    assert len(fits.rows) == 10
    assert (over.code, over.field) == ("cypher_run_limit", "max_rows")
    assert str(over) == "run_cypher stopped the query at its max_rows cap of 10 rows"
    assert len(raised.rows) == 11


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"timeout": 0}, "timeout must be a positive number of seconds, got 0"),
        ({"timeout": True}, "timeout must be a positive number of seconds, got True"),
        ({"max_rows": 1.5}, "max_rows must be a positive integer, got 1.5"),
    ],
)
def test_bad_limits_raise_invalid_argument(kwargs, message):
    g = fresh_graph("cypher-bad")
    with pytest.raises(ValidationError) as caught:
        run(g.run_cypher("RETURN 1 AS n", **kwargs))
    assert (caught.value.code, str(caught.value)) == ("invalid_argument", message)
    with pytest.raises(ValidationError, match="cypher_timeout must be a positive number of seconds, got -1"):
        SelfGraph(make_store(), cypher_timeout=-1)
