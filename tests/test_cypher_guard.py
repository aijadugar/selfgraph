from helpers import FULL_CYPHER, fresh_graph, rows_cypher, run, skip_without_cypher

from selfgraph._cypher_guard import timeout_ms


def test_timeout_ms_clamps_a_timeout_too_large_for_milliseconds():
    assert timeout_ms(1e306) == 2**53 - 1
    assert timeout_ms(0.0001) == 1
    assert timeout_ms(0.3) == 300


@skip_without_cypher
def test_run_cypher_accepts_a_timeout_too_large_for_milliseconds():
    g = fresh_graph("huge-timeout")
    rows = run(g.run_cypher(*rows_cypher(g, 1, "n"), timeout=1e306)).rows
    assert rows == [{"n": 1}] if FULL_CYPHER else len(rows) == 1
