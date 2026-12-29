from __future__ import annotations

import asyncio

import pytest

from selfgraph import _ops


def _lister(total: int, calls: list[tuple[int, int]], server_cap: int | None = None):
    async def fetch(*, skip: int, limit: int) -> list[int]:
        calls.append((skip, limit))
        return list(range(total))[skip : skip + min(limit, server_cap or limit)]

    return fetch


def test_a_long_read_takes_a_few_growing_pages():
    calls: list[tuple[int, int]] = []
    assert asyncio.run(_ops._paged(_lister(51_000, calls))) == list(range(51_000))
    assert [limit for _, limit in calls] == [500, 1000, 2000, 4000, *[8000] * 7]


@pytest.mark.parametrize("server_cap", [None, 1200, 5000])
def test_growing_pages_read_every_row_under_a_server_row_cap(server_cap: int | None):
    for total in (0, 499, 500, 501, 1500, 1501):
        assert asyncio.run(_ops._paged(_lister(total, [], server_cap))) == list(range(total))
    calls: list[tuple[int, int]] = []
    assert asyncio.run(_ops._paged(_lister(12_345, calls, server_cap))) == list(range(12_345))
    assert len(calls) <= 12


@pytest.mark.parametrize(("kind", "type"), [("relation", "KNOWS"), ("preference", "PREFERS")])
def test_versions_of_many_ids_are_whole_under_a_server_row_cap(kind, type):
    ids = [f"{kind}:{i:03}" for i in range(100)]
    asked: list[int] = []

    class Capped:
        async def edge_versions(self, ns, from_label, to_label, wanted):
            asked.append(len(wanted))
            return [{"type": type, "props": {"id": i, "revision": n}} for i in wanted for n in range(13)][:1200]

    found = asyncio.run(_ops._relation_versions(Capped(), "n", ids, kind))
    assert {i: [e["props"]["revision"] for e in rows] for i, rows in found.items()} == {i: list(range(13)) for i in ids}
    assert asked == [100, 50, 25, 25, 50, 25, 25]
