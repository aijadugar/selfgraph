import asyncio
import importlib.util
import os
import random
import subprocess
import sys
import textwrap
import threading
import time
from itertools import islice, permutations
from pathlib import Path

import pytest
from helpers import cli, fresh_graph, mcp_session, run

import selfgraph
from selfgraph import ValidationError, resolution
from selfgraph.resolution import DefaultResolver

PEOPLE = [
    {"type": "Person", "name": "Ada Lovelace", "external_ids": {"crm": "1"}},
    {"type": "Person", "name": "Augusta King", "external_ids": {"crm": "1"}},
    {"type": "Person", "name": "Jonathan Smithers"},
    {"type": "Person", "name": "Jonathon Smithers"},
]
FACTS = {
    "entities": [
        *PEOPLE,
        {"type": "Company", "name": "Initech", "external_ids": {"crm": "7"}},
        {"type": "Company", "name": "Initech Systems", "aliases": ["Initech"]},
        {"type": "Company", "name": "Initrode", "external_ids": {"crm": "7"}},
        {"type": "Product", "name": "Initech"},
        {"type": "Place", "name": "New York", "aliases": ["NYC"]},
        {"type": "Place", "name": "Big Apple", "aliases": ["Nyc"]},
        {"type": "Project", "name": "Project 12"},
        {"type": "Project", "name": "Project 13"},
    ],
    "relations": [{"from_entity": "person:ada-lovelace", "type": "VISITED", "to_entity": "place:nyc"}],
}
INITECH = ["company:initech", "company:initech-systems", "company:initrode"]
ADA = ["person:ada-lovelace", "person:augusta-king"]
SMITHERS = ["person:jonathan-smithers", "person:jonathon-smithers"]
NYC = ["place:big-apple", "place:new-york"]


ANAGRAMS = [{"type": "Person", "name": "Person " + "".join(p)} for p in islice(permutations("abcdefgh"), 80)]
WORDS = "Ada ada Lovelace Lovelase Jon John Jonathan Smithers Jr II C++ C# C GPT-4 4o 12 13 A B Acme acme Corp Corp."
WORDS = [*WORDS.split(), "Café", "Cafe", "Straße", "STRASSE"]


def _random_facts(rng):
    """Draw a graph of names, aliases, and external ids that pair by every signal, typos included.

    @param rng (random.Random): the random source.
    @return (dict): the facts.
    """

    def name():
        words = [rng.choice(WORDS) for _ in range(rng.randint(1, 3))]
        if rng.random() < 0.3:
            i = rng.randrange(len(words))
            at = rng.randrange(len(words[i]) + 1)
            words[i] = words[i][:at] + rng.choice("aeiotrs") + words[i][at + 1 :]
        return " ".join(words)

    return {
        "entities": [
            {
                "type": rng.choice(["Person", "person", "Company"]),
                "name": name(),
                "aliases": [name() for _ in range(rng.choice([0, 0, 1, 2]))],
                "external_ids": {"crm": str(rng.randrange(4))} if rng.random() < 0.15 else {},
            }
            for _ in range(rng.randint(2, 40))
        ]
    }


def _graph(**kwargs):
    g = fresh_graph("dupes", resolver="exact", **kwargs)
    run(g.insert.facts(FACTS, placeholders=True))
    return g


def _groups(g, **kwargs):
    return [(d.entities, d.reason, round(d.confidence, 4)) for d in run(g.maintenance.duplicate_entities(**kwargs))]


def test_duplicate_entities_groups_pairs_the_default_resolver_would_merge():
    g = _graph()
    assert run(g.entities.get("place:nyc")).placeholder
    assert _groups(g) == [
        (INITECH, "external_id", 1.0),
        (ADA, "external_id", 1.0),
        (SMITHERS, "similarity", 0.9765),
        (NYC, "alias", 0.95),
    ]
    assert _groups(g, limit=1) == [(INITECH, "external_id", 1.0)]
    assert _groups(g, type="PERSON", threshold=1) == [(ADA, "external_id", 1.0)]
    assert _groups(g, threshold=0.5, type="project") == []


def test_duplicate_entities_keeps_names_ending_in_different_capitals_apart():
    g = fresh_graph("dupes", resolver="exact")
    teams = [
        *({"type": "Team", "name": f"Team{c}"} for c in "ABCDE"),
        {"type": "Team", "name": "Team B"},
        {"type": "Team", "name": "Server 1"},
        {"type": "Team", "name": "Server 2"},
        {"type": "Team", "name": "Lovelace"},
        {"type": "Team", "name": "Lovelase"},
        {"type": "Team", "name": "Widget"},
        {"type": "Team", "name": "Widgets"},
        {"id": "team:acme-dot", "type": "Team", "name": "Acme Corp."},
        {"type": "Team", "name": "Acme Corp"},
        {"id": "team:initech-caps", "type": "Team", "name": "INITECH"},
        {"type": "Team", "name": "Initech"},
    ]
    run(g.insert.facts({"entities": teams}))
    assert _groups(g) == [
        (["team:acme-corp", "team:acme-dot"], "similarity", 0.98),
        (["team:widget", "team:widgets"], "similarity", 0.9714),
        (["team:team-b", "team:teamb"], "similarity", 0.9667),
        (["team:initech", "team:initech-caps"], "alias", 0.95),
        (["team:lovelace", "team:lovelase"], "similarity", 0.95),
    ]


def test_duplicate_entities_pairs_names_that_derive_one_id_at_any_threshold():
    g = fresh_graph("dupes", resolver="exact")
    companies = [
        {"id": "company:a1", "type": "Company", "name": "Acme Corp"},
        {"id": "company:a2", "type": "Company", "name": "Acme Corporation"},
        {"id": "company:b1", "type": "Company", "name": "Bolt SAS", "external_ids": {"crm": "1"}},
        {"id": "company:b2", "type": "Company", "name": "Bolt", "external_ids": {"crm": "2"}},
    ]
    run(g.insert.facts({"entities": companies}))
    assert _groups(g, threshold=1.0) == [(["company:a1", "company:a2"], "alias", 0.95)]


def test_duplicate_entities_follows_schema_type_compatibility_and_feeds_merge():
    schema = {"entities": [{"name": "Org"}, {"name": "Company", "parent": "Org"}, {"name": "Person"}]}
    g = fresh_graph("dupes", schema=schema, resolver="exact")
    entities = [
        {"type": "Org", "name": "Acme", "external_ids": {"t": "1"}},
        {"type": "Company", "name": "Acme Widgets", "external_ids": {"t": "1"}},
        {"type": "Person", "name": "Acme", "external_ids": {"t": "1"}},
    ]
    run(g.insert.facts({"entities": entities}))
    pair = ["company:acme-widgets", "org:acme"]
    assert _groups(g) == _groups(g, type="company") == [(pair, "external_id", 1.0)]
    assert _groups(g, type="Person") == []
    run(g.entities.merge("org:acme", "company:acme-widgets"))
    assert _groups(g) == []


@pytest.mark.parametrize(
    "kwargs, field",
    [
        ({"threshold": 0}, "threshold"),
        ({"threshold": 1.5}, "threshold"),
        ({"threshold": True}, "threshold"),
        ({"limit": 0}, "limit"),
        ({"max_comparisons": 0}, "max_comparisons"),
        ({"max_comparisons": 1.5}, "max_comparisons"),
    ],
)
def test_duplicate_entities_validates_threshold_and_limit(kwargs, field):
    g = fresh_graph("dupes")
    with pytest.raises(ValidationError) as exc:
        run(g.maintenance.duplicate_entities(**kwargs))
    assert exc.value.field == field


def test_duplicate_entities_refuses_a_similarity_pass_over_max_comparisons():
    g = _graph()
    full = _groups(g)
    assert _groups(g, max_comparisons=16) == full
    with pytest.raises(ValidationError) as exc:
        run(g.maintenance.duplicate_entities(max_comparisons=15))
    assert (exc.value.code, exc.value.field) == ("scan_too_large", "max_comparisons")
    assert str(exc.value) == (
        "duplicate_entities would compare 16 same-type name and alias pairs, more than max_comparisons 15; "
        "the largest type 'Person' has 4 entities"
    )
    assert _groups(g, type="Place", max_comparisons=4) == [(NYC, "alias", 0.95)]
    with pytest.raises(ValidationError, match="compare 4 same-type name and alias pairs"):
        run(g.maintenance.duplicate_entities(type="Place", max_comparisons=3))
    assert run(fresh_graph("dupes_empty").maintenance.duplicate_entities(max_comparisons=1)) == []


def test_duplicate_entities_matches_scoring_every_pair_on_random_graphs(monkeypatch):
    rng = random.Random(965)
    for i in range(25):
        g = fresh_graph(f"dupes_random{i}", resolver="exact")
        run(g.insert.facts(_random_facts(rng)))
        threshold = rng.choice([0.3, 0.6, 0.8, 0.92, 1.0])
        blocked = _groups(g, threshold=threshold, limit=1000)
        with monkeypatch.context() as m:
            m.setattr(resolution, "_similar_later", lambda b, _: (set(range(j + 1, len(b))) for j in range(len(b))))
            assert _groups(g, threshold=threshold, limit=1000) == blocked


def test_duplicate_entities_scores_only_pairs_that_can_pair(monkeypatch):
    scored = []
    score = DefaultResolver.score
    monkeypatch.setattr(DefaultResolver, "score", lambda self, a, b: scored.append(b.id) or score(self, a, b))
    g = fresh_graph("dupes_blocked", resolver="exact")
    numbered = [{"type": "Project", "name": f"Project {i}"} for i in range(200)]
    run(g.insert.facts({"entities": [*numbered, *PEOPLE]}))
    assert _groups(g) == [(ADA, "external_id", 1.0), (SMITHERS, "similarity", 0.9765)]
    assert sorted(scored) == ["person:augusta-king", "person:jonathon-smithers"]


def test_duplicate_entities_scores_pairs_off_the_event_loop(monkeypatch):
    threads = set()
    score = DefaultResolver.score

    def spy(self, candidate, ent):
        threads.add((threading.get_ident(), threading.current_thread().name.startswith("selfgraph-duplicates")))
        return score(self, candidate, ent)

    monkeypatch.setattr(DefaultResolver, "score", spy)
    g = _graph()

    async def scan():
        await g.maintenance.duplicate_entities()
        return threading.get_ident()

    loop_thread = run(scan())
    assert threads and all(dedicated and ident != loop_thread for ident, dedicated in threads)


def _slow_scores(monkeypatch):
    """Make every pair score take a millisecond and count the scores, so a scan is long enough to cancel.

    @param monkeypatch (Any): the pytest monkeypatch fixture.
    @return (list[int]): the scoring thread's id, once per scored pair.
    """
    scored = []
    score = DefaultResolver.score

    def slow(self, candidate, ent):
        scored.append(threading.get_ident())
        time.sleep(0.001)
        return score(self, candidate, ent)

    monkeypatch.setattr(DefaultResolver, "score", slow)
    return scored


def test_a_cancelled_duplicate_scan_stops_and_the_next_call_does_not_wait(monkeypatch):
    scored = _slow_scores(monkeypatch)
    g = fresh_graph("dupes_cancel", resolver="exact")
    run(g.insert.facts({"entities": ANAGRAMS}))

    async def cancel_then_call():
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(g.maintenance.duplicate_entities(), 0.2)
        started = time.monotonic()
        assert await g.maintenance.duplicate_entities(type="Place") == []
        waited = time.monotonic() - started
        stopped_at = len(scored)
        await asyncio.sleep(0.2)
        return waited, stopped_at, len(scored)

    waited, stopped_at, later = run(cancel_then_call())
    assert waited < 1
    assert later - stopped_at <= 1 and stopped_at < 3160 / 2

    def broken(self, candidate, ent):
        raise RuntimeError("scorer broke")

    monkeypatch.setattr(DefaultResolver, "score", broken)
    with pytest.raises(RuntimeError, match="scorer broke"):
        run(_graph().maintenance.duplicate_entities())


def test_overlapping_duplicate_scans_share_two_scoring_threads(monkeypatch):
    g = fresh_graph("dupes_slots", resolver="exact")
    run(g.insert.facts({"entities": ANAGRAMS}))
    scored = []
    two_scoring, third_refused, resume = threading.Event(), threading.Event(), threading.Event()
    acquire = resolution._SCAN_SLOTS.acquire

    def held(self, candidate, ent):
        scored.append(threading.get_ident())
        if len(set(scored)) == 2:
            two_scoring.set()
        resume.wait(60)

    def watched(blocking=True):
        got = acquire(blocking=blocking)
        if not got:
            third_refused.set()
        return got

    monkeypatch.setattr(DefaultResolver, "score", held)
    monkeypatch.setattr(resolution._SCAN_SLOTS, "acquire", watched)

    async def overlap():
        scans = [asyncio.create_task(g.maintenance.duplicate_entities()) for _ in range(3)]
        try:
            assert await asyncio.to_thread(third_refused.wait, 30)
            assert await asyncio.to_thread(two_scoring.wait, 30)
            for scan in scans:
                scan.cancel()
            await asyncio.gather(*scans, return_exceptions=True)
        finally:
            resume.set()
        return await asyncio.wait_for(g.maintenance.duplicate_entities(type="Place"), 30)

    assert run(overlap()) == []
    assert len(scored) == len(set(scored)) == 2


def test_a_running_duplicate_scan_does_not_hold_the_process_open(tmp_path):
    pytest.importorskip("kuzu")
    script = textwrap.dedent(
        """
        import asyncio, sys, time
        from itertools import islice, permutations
        from selfgraph import KuzuStore, SelfGraph
        from selfgraph.resolution import DefaultResolver

        score = DefaultResolver.score
        DefaultResolver.score = lambda self, a, b: (time.sleep(0.001), score(self, a, b))[1]

        async def main():
            g = SelfGraph(store=KuzuStore(sys.argv[1]), resolver="exact")
            names = ["P " + "".join(p) for p in islice(permutations("abcdefgh"), 150)]
            await g.insert.facts({"entities": [{"type": "Person", "name": n} for n in names]})
            asyncio.get_running_loop().create_task(g.maintenance.duplicate_entities())
            await asyncio.sleep(0.3)

        asyncio.run(main())
        """
    )
    started = time.monotonic()
    env = {**os.environ, "PYTHONPATH": str(Path(selfgraph.__file__).parents[1])}
    argv = [sys.executable, "-c", script, str(tmp_path / "g.kuzu")]
    done = subprocess.run(argv, env=env, timeout=60, check=False)
    assert done.returncode == 0
    assert time.monotonic() - started < 8


def test_cli_duplicate_entities(capsys):
    g = _graph()
    out = cli(g, ["maintenance", "duplicate-entities", "--type", "person", "--threshold", "1", "--limit", "5"], capsys)
    assert out == {"items": [{"entities": ADA, "reason": "external_id", "confidence": 1.0}], "next_cursor": None}
    with pytest.raises(ValidationError) as exc:
        cli(g, ["maintenance", "duplicate-entities", "--max-comparisons", "10"], capsys)
    assert exc.value.code == "scan_too_large"


@pytest.mark.skipif(importlib.util.find_spec("mcp") is None, reason="mcp is not installed")
def test_mcp_duplicate_entities_is_read_only():
    with mcp_session("dupesmcp") as srv:
        run(srv.insert_facts({"entities": PEOPLE}, resolver="exact"))
        res = run(srv.maintenance_duplicate_entities(type="Person", limit=1))
        assert res == [{"entities": ADA, "reason": "external_id", "confidence": 1.0}]
        tools = {t.name: t.annotations for t in run(srv.build_server().list_tools())}
        assert tools["maintenance_duplicate_entities"].model_dump(by_alias=True)["readOnlyHint"] is True


@pytest.mark.skipif(importlib.util.find_spec("mcp") is None, reason="mcp is not installed")
def test_mcp_duplicate_entities_bounds_the_scan_by_default():
    with mcp_session("dupesmcp") as srv:
        tools = {t.name: t for t in run(srv.build_server().list_tools())}
        tool = tools["maintenance_duplicate_entities"]
        assert tool.input_schema["properties"]["max_comparisons"]["default"] == 1_000_000
        assert "scan_too_large" in tool.description
        run(srv.insert_facts({"entities": PEOPLE}, resolver="exact"))
        with pytest.raises(ValidationError) as exc:
            run(srv.maintenance_duplicate_entities(max_comparisons=5))
        assert exc.value.code == "scan_too_large"
        assert len(run(srv.maintenance_duplicate_entities(max_comparisons=None))) == 2
