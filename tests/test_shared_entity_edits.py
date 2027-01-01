import asyncio
import json
import random
import re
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


def _hub(i, hub=None, **relation):
    leads = [{"from_entity": HUB, "type": "LED_BY", "to_entity": f"person:p{i % 3}", **relation}] if relation else []
    people = [{"type": "Person", "name": f"P{i % 3}"}] if relation else []
    return {"entities": [{"type": "Company", "name": "Acme", **(hub or {})}, *people], "relations": leads}


@pytest.mark.parametrize(
    "hub", [{}, {"aliases": ["ACME Corp"], "properties": {"tier": "gold"}}], ids=["name", "values"]
)
def test_erasing_a_source_reads_no_more_when_more_sources_state_its_entity(monkeypatch, hub):
    reads = {}
    for mentions in (40, 120):
        g = fresh_graph("hub")
        for i in range(mentions):
            run(_save(g, i, facts=_note(i, **hub)))
        found = reads[mentions] = []

        def count(name, g=g, found=found):
            real = getattr(g.store, name)

            async def counted(*args, **kwargs):
                rows = await real(*args, **kwargs)
                found[-1] += len(rows)
                return rows

            return counted

        with monkeypatch.context() as patch:
            for name in ("match_nodes", "match_edges"):
                patch.setattr(g.store, name, count(name))
            for work in (
                g.sources.erase("n1", dry_run=True),
                g.sources.erase("n1"),
                g.sources.erase("n2"),
                _save(g, "new", facts=_note("new", **hub)),
            ):
                found.append(0)
                run(work)
        assert run(_state(g)) == (mentions - 1, mentions - 1, True)
        kept = run(g.entities.get(HUB))
        assert (kept.aliases, kept.properties) == (hub.get("aliases", []), hub.get("properties", {}))
    slack = 3 if hub else 0
    assert all(many <= few + slack for few, many in zip(reads[40], reads[120], strict=True)), reads


@pytest.mark.parametrize("other", ["none", "retired", "current"])
def test_erase_leaves_no_value_that_only_the_erased_source_stated_on_an_entity_with_many_sources(other):
    g, gold = fresh_graph("hub"), {"aliases": ["ACME Corp"], "properties": {"tier": "gold"}}
    for i in range(20 if other == "retired" else 80):
        run(_save(g, i, facts=NAMED))
    run(_save(g, 2, "silver.", _hub(2, {"properties": {"tier": "silver"}})))
    if other != "none":
        run(_save(g, 1, "gold.", _hub(1, gold)))
    run(_save(g, 0, "gold.", _hub(0, gold)))
    if other == "retired":
        run(g.sources.retire("n1"))
    else:
        bronze = _hub(0, {"properties": {"tier": "bronze", "desk": "9"}})
        run(_save(g, 0, "bronze.", bronze, replace_source=False))
    run(g.sources.erase("n0"))
    node = run(g.store.get_node(g.namespace, "Entity", HUB))
    held = json.dumps([node["properties_json"], node.get("history_json")])
    assert "bronze" not in held and "desk" not in held
    assert ("gold" in held, bool(node.get("aliases"))) == (other == "current", other != "none")
    assert run(g.entities.get(HUB)).properties == {"tier": "gold" if other == "current" else "silver"}
    count, live, trusted = run(_state(g))
    assert (count, trusted) == (live, True)


async def _dump(g):
    """Read what a graph stores but its witnesses, with each time as its place among all of them."""
    rows = [("edge", e) for e in await g.store.match_edges(g.namespace, from_label="Entity", to_label="Entity")]
    for label in ("Entity", "Evidence", "Source", "SourceVersion", "Chunk", "EntityMerge", "Tombstone"):
        found = await g.store.match_nodes(g.namespace, label)
        drop = ("id", "move_id") if label == "Tombstone" else ("move_id",)
        rows += [(label, {k: v for k, v in row.items() if k not in drop and v is not None}) for row in found]
    lines = "\n".join(json.dumps(row, sort_keys=True, default=str) for row in rows).replace(g.namespace, "ns")
    stamp = re.compile(r"\d{4}-\d\d-\d\dT[\d:.]+(?:Z|\+00:00)?")
    order = {at: f"t{i}" for i, at in enumerate(sorted(set(stamp.findall(lines))))}
    return sorted(stamp.sub(lambda m: order[m[0]], lines).split("\n"))


def _random_steps(pick):
    """Draw writes that give one company shared and lone values, a capped relation, hand edits, and a merge."""

    def stated(i):
        properties = {k: pick.choice(["a", "b", f"only {i}"]) for k in ("tier", "desk") if pick.random() < 0.4}
        hub = {"properties": properties, "aliases": pick.sample(["AC", f"A{i}"], pick.randrange(3))}
        return _hub(i, hub, **({"event_time": f"20{pick.randint(10, 25)}-01-01"} if pick.random() < 0.3 else {}))

    steps = [lambda g, i=i, facts=stated(i): _save(g, i, facts=facts) for i in range(26)]
    for _ in range(12):
        i, take, value = pick.randrange(26), pick.randrange(3), pick.choice("abc")
        facts = stated(i)
        kinds = [
            lambda g, i=i, take=take, facts=facts: _save(g, i, f"take {take}.", facts),
            lambda g, i=i, take=take, facts=facts: _save(g, i, f"take {take}.", facts, event_time=OLD),
            lambda g, value=value: g.entities.update(HUB, properties={"tier": value}),
            lambda g, i=i: g.sources.retire(f"n{i}"),
        ]
        steps.append(pick.choice(kinds))
    globex = {"entities": [{"type": "Company", "name": "Globex", "properties": {"desk": "g"}}]}
    merge = [
        lambda g: g.insert.facts(globex, source_id="n3"),
        lambda g: g.entities.merge(HUB, "company:globex"),
    ]
    return [*steps, *(merge if pick.random() < 0.5 else []), lambda g: _save(g, 4)]


@pytest.mark.parametrize("seed", range(4))
def test_random_erases_store_what_reading_all_evidence_stores(seed):
    pick = random.Random(seed)
    schema = {"entities": [{"name": "Company"}, {"name": "Person"}, {"name": "Ticket"}]}
    schema["relations"] = [{"type": "LED_BY", "from": {"types": ["Company"], "max_count": 1}}, {"type": "ABOUT"}]
    quick, full = (fresh_graph("hub", schema=schema) for _ in range(2))
    for step in _random_steps(pick):
        for g in (quick, full):
            run(step(g))
    for i in pick.sample(range(26), 5):
        trusted = run(_state(quick))[2]
        plan = run(quick.sources.erase(f"n{i}", dry_run=True))
        run(_ops._drop_witnesses(full.store, full.namespace, [HUB]))
        done, expected = (run(g.sources.erase(f"n{i}")) for g in (quick, full))
        assert done == expected
        assert (plan.erased, plan.evidence) == (done.erased, done.evidence)
        assert run(_dump(quick)) == run(_dump(full))
        count, live, still = run(_state(quick))
        assert (count, still) == (live, trusted and count >= 16)


def test_an_erase_does_not_bring_back_a_relation_that_is_current_again():
    g = _shared(20, facts=NAMED)
    for i, who in enumerate(("ann", "bob")):
        run(_save(g, who, facts=_hub(i, event_time="2020-01-01")))
    led = {r.to_entity: r.id for r in run(g.relations.list()).items}
    ann, bob = led["person:p0"], led["person:p1"]
    at = run(g.store.get_current_edge(g.namespace, bob))["props"]["created_at"]
    ended = {"is_current": False, "invalidated_by": bob, "invalidated_at": at, "invalidated_known_at": at}
    run(g.store.update_current_edge(g.namespace, ann, ended))
    edge = run(g.store.list_edge_versions(g.namespace, bob))
    assert [e["props"]["id"] for e in run(_ops.retired_by(g.store, g.namespace, edge, {bob}, True))] == [ann]
    run(_save(g, "again", facts=_hub(0, event_time=None)))
    assert [v.is_current for v in run(g.relations.versions(ann))] == [True, False]
    assert run(_ops.retired_by(g.store, g.namespace, edge, {bob}, True)) == []
    run(g.sources.erase("nbob"))
    assert [v.is_current for v in run(g.relations.versions(ann))] == [True, False]
    assert run(_state(g))[2]


def _erase_both(monkeypatch, quick, full, source):
    """Erase a source of two equal graphs, the second with every relation read, and count the edge rows each reads."""
    owner = next(cls for cls in type(quick.store).__mro__ if "match_edges" in vars(cls))
    real, results, reads = owner.match_edges, [], []

    async def counted(self, *args, **kwargs):
        if len(reads) == 2 and kwargs.get("equals") == {"is_current": False}:
            del kwargs["equals"]
        rows = await real(self, *args, **kwargs)
        reads[-1] += len(rows)
        return rows

    with monkeypatch.context() as patch:
        patch.setattr(owner, "match_edges", counted)
        for g in (quick, full):
            reads.append(0)
            results.append(run(g.sources.erase(source)))
    assert results[0] == results[1]
    assert run(_dump(quick)) == run(_dump(full))
    return reads


def _leaders(mentions, by="limit"):
    """Give a company many unrelated relations and three leaders, each from its own source and replaced by the next."""
    schema = {"entities": [{"name": "Company"}, {"name": "Person"}, {"name": "Ticket"}]}
    cap = {"from": {"types": ["Company"], "max_count": 1}} if by == "limit" else {}
    schema["relations"] = [{"type": "LED_BY", **cap}, {"type": "HAS"}]
    g = fresh_graph("hub", schema=schema, contradiction="supersede")
    for i in range(mentions):
        has = [{"from_entity": HUB, "type": "HAS", "to_entity": f"ticket:t{i}"}]
        run(_save(g, i, facts={**_note(i), "relations": has}))
    for i in range(3):
        run(_save(g, f"led{i}", facts=_hub(i, event_time=f"201{i}-01-01")))
    ends = {"from_label": "Entity", "to_label": "Entity", "type": "LED_BY"}
    rows = {row["to_id"]: row["props"] for row in run(g.store.match_edges(g.namespace, **ends))}
    led = [rows[f"person:p{i}"] for i in range(3)]
    for old, new in zip(led, led[1:] if by == "judge" else (), strict=False):
        at = {"invalidated_at": new["event_time"], "invalidated_known_at": new["created_at"]}
        ended = {"is_current": False, "invalidated_by": new["id"], **at}
        run(g.store.update_current_edge(g.namespace, old["id"], ended))
    return g, [edge["id"] for edge in led]


@pytest.mark.parametrize("by", ["limit", "judge"])
def test_erasing_a_replaced_relation_reads_no_more_when_more_relations_touch_its_entity(monkeypatch, by):
    reads = {}
    for mentions in (20, 60):
        (quick, [first, second, last]), (full, _) = (_leaders(mentions, by) for _ in range(2))
        before = run(quick.relations.versions(first))
        assert [(v.is_current, v.invalidated_by) for v in before] == [(False, second)]
        one = _erase_both(monkeypatch, quick, full, "nled1")
        after = run(quick.relations.versions(first))
        assert (after[0].is_current, after[0].invalidated_by) == (False, last)
        if by == "judge":
            assert after == [before[0].model_copy(update={"invalidated_by": last})]
        else:
            assert after[1:] == before
        two = _erase_both(monkeypatch, quick, full, "nled2")
        again = run(quick.relations.versions(first))
        assert [v.is_current for v in again] == [True, *(False for _ in after)]
        assert again[1:] == after
        assert min(one[1] - one[0], two[1] - two[0]) >= mentions
        reads[mentions] = one[0], two[0]
    assert reads[20] == reads[60]


@pytest.mark.parametrize("states", ["erased", "replaced"])
def test_erasing_reads_no_more_relations_when_a_retired_source_states_one_of_them(monkeypatch, states):
    reads = {}
    for mentions in (20, 60):
        (quick, ids), (full, _) = (_leaders(mentions) for _ in range(2))
        for g in (quick, full):
            if states == "erased":
                run(_save(g, "too", facts=_hub(2, event_time="2012-01-01")))
            run(g.sources.retire("ntoo" if states == "erased" else "nled1"))
        quick_reads, full_reads = _erase_both(monkeypatch, quick, full, "nled2")
        ends = {"from_label": "Entity", "to_label": "Entity", "type": "LED_BY", "current_only": True}
        rows = run(quick.store.match_edges(quick.namespace, **ends))
        assert [row["props"]["id"] for row in rows] == [ids[1 if states == "erased" else 0]]
        assert full_reads - quick_reads >= mentions
        reads[mentions] = quick_reads
    assert reads[20] == reads[60]
