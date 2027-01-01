import asyncio
import random
from contextlib import suppress

import pytest
from helpers import AUTO_COMMIT, cut_store_write, fresh_graph, run

from selfgraph import Extraction, SelfGraphError, _ops

HUB, OLD = "company:acme", "2001-01-01"
NAMED = {"entities": [{"type": "Company", "name": "Acme"}]}


def _note(i, **hub):
    ticket, about = f"ticket:t{i}", {"type": "ABOUT", "to_entity": HUB}
    entities = [{"type": "Company", "name": "Acme", **hub}, {"type": "Ticket", "name": f"T{i}"}]
    return {"entities": entities, "relations": [{"from_entity": ticket, **about}]}


def _alone(i):
    return {"entities": [{"type": "Ticket", "name": f"T{i}"}]}


def _save(g, i, text="about Acme.", facts=None, **options):
    options = {"replace_source": True, **options}
    return g.insert.text(f"T{i} {text}", source_id=f"n{i}", facts=facts or _note(i), **options)


class _Notes:
    async def extract(self, document):
        """Read a note's facts. @param document (ParsedDocument): the note. @return (Extraction): the facts."""
        return Extraction.model_validate(_note(document.text.split()[0][1:]))


def _shared(mentions, **options):
    g = fresh_graph("hub", extractor=_Notes())
    for i in range(mentions):
        run(g.insert.text(f"T{i} about Acme.", source_id=f"n{i}", **options))
    return g


async def _state(g):
    """Read the company's stored count, its count from all its evidence, and whether the next write trusts the first."""
    count = (await g.store.get_node(g.namespace, "Entity", HUB))["source_count"]
    rows = await _ops._nodes_where(g.store, g.namespace, "Evidence", "target_id", [HUB])
    live = await _ops._live_sources(g.store, g.namespace, rows)
    return count, len(live.get(HUB, ())), HUB in await _ops._witnessed(g.store, g.namespace, {HUB: count})


def _exact(g):
    count, live, trusted = run(_state(g))
    return count == live or not trusted


def test_editing_a_source_reads_the_same_evidence_however_many_sources_state_its_entity(monkeypatch):
    reads = {}
    for mentions in (20, 60):
        g = _shared(mentions)
        owner = next(cls for cls in type(g.store).__mro__ if "match_nodes" in vars(cls))
        steps = {
            "edit": _save(g, 1, "edited."),
            "second edit": _save(g, 2, "edited."),
            "add after an edit": _save(g, "new", replace_source=False),
            "earlier text again": _save(g, 1),
            "same text, fewer facts": _save(g, 3, facts=_alone(3)),
            "backfill": _save(g, 4, "long ago.", event_time=OLD),
            "retire": g.sources.retire("n5"),
            "saved again": _save(g, 5, replace_source=False),
            "add at the end": _save(g, "last", replace_source=False),
        }
        found = reads[mentions] = dict.fromkeys(steps, 0)
        for step, work in steps.items():

            async def counted(self, ns, label, *args, real=owner.match_nodes, step=step, found=found, **kwargs):
                rows = await real(self, ns, label, *args, **kwargs)
                found[step] += len(rows) if label == "Evidence" else 0
                return rows

            with monkeypatch.context() as patch:
                patch.setattr(owner, "match_nodes", counted)
                run(work)
        assert run(_state(g)) == (mentions + 2, mentions + 2, True)
    assert reads[20] == reads[60]
    assert min(reads[20].values()) > 0


def test_the_count_stays_exact_around_the_smallest_count_that_has_a_witness():
    g = _shared(17)
    run(g.sources.retire("n0"))
    assert run(_state(g)) == (16, 16, True)
    run(_save(g, 1, "alone.", _alone(1)))
    assert run(_state(g)) == (15, 15, False)
    saved = run(_save(g, 1))
    assert run(_state(g))[:2] == (16, 16)
    assert [e.source_count for e in saved.entities if e.id == HUB] == [16]
    run(_save(g, 0))
    assert run(_state(g)) == (17, 17, True)


@pytest.mark.parametrize("mentions", [18, 3])
def test_backfilled_text_does_not_count_for_an_entity_the_current_text_dropped(mentions):
    g = _shared(mentions)
    run(_save(g, 1, "alone.", _alone(1)))
    saved = run(_save(g, 1, "long ago.", event_time=OLD))
    assert run(_state(g)) == (mentions - 1, mentions - 1, mentions == 18)
    assert [e.source_count for e in saved.entities if e.id == HUB] == [mentions - 1]


@pytest.mark.parametrize(
    ("options", "count"), [({}, 21), ({"replace_source": False}, 21), ({"event_time": OLD}, 20)], ids=str
)
def test_an_earlier_text_that_now_names_an_entity_counts_its_source_once(options, count):
    g = _shared(20)
    run(_save(g, "new", "first.", _alone("new")))
    run(_save(g, "new", "second.", _alone("new")))
    saved = run(_save(g, "new", "first.", **options))
    assert run(_state(g)) == (count, count, True)
    assert [e.source_count for e in saved.entities if e.id == HUB] == [count]
    run(g.sources.retire("nnew"))
    assert run(_state(g)) == (20, 20, True)


def test_a_backfill_that_closes_one_of_two_current_texts_stops_counting_it():
    g = _shared(20)
    run(_save(g, "new", "today.", _alone("new")))
    run(_save(g, "new", "long ago.", replace_source=False, event_time=OLD))
    assert run(_state(g))[:2] == (21, 21)
    run(_save(g, "new", "also long ago.", event_time=OLD))
    assert run(_state(g)) == (20, 20, True)


@pytest.mark.parametrize("version", ["n2:manual", "unrecorded"])
def test_evidence_outside_the_versions_of_an_edited_source_never_leaves_a_wrong_count_trusted(version):
    g = _shared(20)
    row = run(g.store.match_nodes(g.namespace, "Evidence", equals={"target_id": HUB, "source_id": "n2"}))[0]
    row = {**row, "id": "evidence:extra", "source_version": version}
    run(g.store.upsert_node(g.namespace, "Evidence", row["id"], row))
    for work in (
        _save(g, 2, "alone.", _alone(2)),
        g.sources.retire("n2"),
        g.sources.erase("n2"),
        _save(g, 1, "edited."),
    ):
        run(work)
        assert _exact(g)
    assert run(_state(g)) == (19, 19, True)


CUT_WRITES = {
    "edit": lambda g, i: _save(g, i, "edited."),
    "edit that drops it": lambda g, i: _save(g, i, "alone.", _alone(i)),
    "retire": lambda g, i: g.sources.retire(f"n{i}"),
    "erase": lambda g, i: g.sources.erase(f"n{i}"),
    "move": lambda g, i: g.insert._move(f"n{i}", f"moved{i}", _ops._ids.text_digest(f"T{i} about Acme.")),
}


@pytest.mark.skipif(not AUTO_COMMIT, reason="a transactional store rolls a stopped write back")
@pytest.mark.parametrize("step", CUT_WRITES)
def test_a_write_stopped_at_any_store_write_never_leaves_a_wrong_count_trusted(monkeypatch, step):
    g, work = _shared(28), CUT_WRITES[step]
    with cut_store_write(g, monkeypatch) as calls:
        run(work(g, 0))
    for i, cut in enumerate(range(max(0, len(calls) - 9), len(calls)), 1):
        with cut_store_write(g, monkeypatch, cut), pytest.raises(Exception):  # noqa: B017
            run(work(g, i))
        assert _exact(g), (calls, cut)
        run(_save(g, i + 10, "edited."))
        assert _exact(g), (calls, cut)
        with suppress(SelfGraphError):
            run(work(g, i))
        run(_save(g, i + 10))
        count, live, trusted = run(_state(g))
        assert (count, trusted) == (live, True), (calls, cut)


@pytest.mark.parametrize("witness", [True, False])
def test_two_writers_that_change_the_same_entity_both_count(monkeypatch, witness):
    g, real = _shared(20, facts=NAMED), _ops._write_source_counts

    async def race(first, second):
        if not witness:
            await g.store.delete_nodes(g.namespace, "SourceCountWitness", [_ops._witness_id(HUB)])
        reached, done = asyncio.Event(), asyncio.Event()

        async def paused(runner, ns, counts):
            """Write the counts once the other writer is through, or a second later, as when it waits for this one."""
            if HUB in counts and not reached.is_set():
                reached.set()
                with suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(done.wait(), 1)
            await real(runner, ns, counts)

        async def other():
            await reached.wait()
            await second
            done.set()

        monkeypatch.setattr(_ops, "_write_source_counts", paused)
        await asyncio.gather(first, other())

    run(race(_save(g, 1, "alone.", _alone(1)), g.sources.retire("n2")))
    assert run(_state(g)) == (18, 18, True)
    run(race(g.sources.retire("n0"), _save(g, "new", facts=NAMED)))
    assert run(_state(g)) == (18, 18, True)
    run(race(_save(g, 3, "edited.", NAMED), g.sources.erase("n4")))
    assert run(_state(g))[:2] == (17, 17)


def test_the_count_is_exact_after_any_order_of_writes_and_a_merge():
    pick, g = random.Random(0), _shared(17)
    steps = [
        lambda i: _save(g, i, f"take {i % 3}."),
        lambda i: _save(g, i, f"take {i % 2}.", replace_source=False),
        lambda i: _save(g, i, f"take {i % 3}.", _alone(i)),
        lambda i: _save(g, i, f"take {i % 2}.", event_time=OLD),
        lambda i: _save(g, i, "more.", _note(i, aliases=[f"A{i}"], properties={"size": i})),
        lambda i: g.insert.facts(NAMED),
        lambda i: g.sources.retire(f"n{i}"),
        lambda i: g.sources.erase(f"n{i}"),
        lambda i: _save(g, i),
    ]
    for _ in range(40):
        with suppress(SelfGraphError):
            run(pick.choice(steps)(pick.randrange(21)))
        count, live, _ = run(_state(g))
        assert count == live
    for i in range(20):
        run(_save(g, i))
    run(g.insert.facts({"entities": [{"type": "Company", "name": "Globex"}]}, source_id="globex"))
    run(g.entities.merge(HUB, "company:globex"))
    run(_save(g, 1, "edited."))
    count, live, trusted = run(_state(g))
    assert (count, trusted) == (live, True)
    run(g.entities.unmerge(run(g.entities.merges(HUB)).items[0].id))
    run(_save(g, 2, "edited."))
    assert run(_state(g)) == (live - 1, live - 1, True)
