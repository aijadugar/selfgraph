from contextlib import nullcontext

import pytest
from helpers import AUTO_COMMIT, PARALLEL_WRITES, FakeLLM, fresh_graph, run

from selfgraph import ConflictError, ValidationError
from selfgraph._serde import L_WRITE_GENERATION
from selfgraph.extraction.extractor import _EntitiesOut, _EntityOut

ACME, WIDGETS, ADA, GLOBEX = "company:acme", "company:acme-widgets", "person:ada", "company:globex"
WRITES = [
    "create_edge",
    "create_edges",
    "delete_edges",
    "delete_edges_touching_by_type",
    "delete_node",
    "delete_nodes",
    "delete_nodes_by",
    "update_current_edge",
    "upsert_node",
    "upsert_nodes",
    "remove_node_label",
]
OPS = {
    "merge": lambda g: g.entities.merge(ACME, WIDGETS),
    "retype": lambda g: g.entities.retype(WIDGETS, "Vendor"),
    "rename_type": lambda g: g.maintenance.rename_type("PARTNER_OF", "ALLIED_WITH", kind="relation", dry_run=False),
    "bridge": lambda g: g.insert.text("Zeta is Acme, or Acme Widgets.", source_id="s4", resolver="fuzzy"),
}


def _graph():
    zeta = _EntityOut(type="Company", name="Zeta", aliases=["Acme", "Acme Widgets"])
    g = fresh_graph("moves", llm=FakeLLM({"_EntitiesOut": _EntitiesOut(entities=[zeta])}))
    entities = [
        {"type": t, "name": n} for t, n in (("Company", "Acme"), ("Company", "Acme Widgets"), ("Person", "Ada"))
    ]
    works = {
        "from_entity": ADA,
        "type": "WORKS_AT",
        "to_entity": WIDGETS,
        "evidence": [{"source_id": "s1", "quote": "q"}],
    }
    facts = {"entities": [*entities, {"type": "Company", "name": "Globex"}], "relations": [works]}
    wid = run(g.insert.facts(facts, source_id="s1")).relations[0].id
    supply = {"id": "relation:supply", "from_entity": GLOBEX, "type": "PARTNER_OF", "to_entity": WIDGETS}
    partner = {"from_entity": WIDGETS, "type": "PARTNER_OF", "to_entity": GLOBEX, "properties": {"since": 2020}}
    facts = {
        "relations": [supply, partner, {"from_entity": WIDGETS, "type": "OWNS", "to_entity": ACME}],
        "preferences": [{"subject_entity": ADA, "key": "vendor", "value_entity": WIDGETS}],
        "decisions": [{"title": "pick", "actor_entity": ADA, "outcome_entity": WIDGETS, "steps": [wid, supply["id"]]}],
    }
    run(g.insert.facts(facts, source_id="s2"))
    run(g.insert.facts({"relations": [{**partner, "properties": {"since": 2021}}]}, source_id="s3"))
    run(g.insert.facts({"relations": [supply]}, source_id="s0"))
    run(g.sources.retire("s0"))
    return g


def _state(g):
    relations = []
    for r in run(g.relations.list(include_invalidated=True, limit=1000)).items:
        found = run(g.relations.get(r.id))
        evidence = sorted((e.source_id, e.quote) for e in run(g.relations.evidence(r.id)).items)
        relations.append((r.id, r.from_entity, r.type, r.to_entity, r.revision, r.is_current, r.properties, evidence))
        relations.append(
            (r.id, None if found is None else (found.from_entity, found.to_entity, found.revision, found.source_count))
        )
    entities = [(e.id, e.type, sorted(e.aliases), e.source_count) for e in run(g.entities.list(limit=1000)).items]
    merges = [
        (m.id, [(rw.kind, rw.id, rw.existed, rw.dropped) for rw in m.rewrites])
        for e in entities
        for m in run(g.entities.merges(e[0])).items
    ]
    prefs = [(p.id, p.subject_entity, p.value_entity) for p in run(g.preferences.list(limit=1000)).items]
    decisions = [
        (d.id, d.actor_entity, d.outcome_entity, [(s.relation_id, s.from_entity, s.to_entity) for s in d.steps])
        for d in run(g.decisions.list(limit=1000)).items
    ]
    evidence = run(g.store.match_nodes(g.namespace, "Evidence", limit=1000))
    via = sorted((e["target_id"], e["source_id"], e.get("via")) for e in evidence)
    return sorted(relations, key=repr), sorted(entities), merges, sorted(prefs), sorted(decisions), via


def _cut_at(g, monkeypatch, k):
    count = [0]
    for name in WRITES:
        real = getattr(g.store, name)

        async def write(*args, real=real, **kwargs):
            if args[1:2] == (L_WRITE_GENERATION,):
                return await real(*args, **kwargs)
            count[0] += 1
            if count[0] == k:
                raise RuntimeError("connection lost")
            return await real(*args, **kwargs)

        monkeypatch.setattr(g.store, name, write)
    return count


@pytest.mark.parametrize("op", sorted(OPS))
def test_a_move_cut_off_at_any_write_is_finished_by_running_it_again(op, monkeypatch):
    g = _graph()
    with monkeypatch.context() as m:
        writes = _cut_at(g, m, 0)
        run(OPS[op](g))
    want = _state(g)
    run(g.close())
    for k in range(1, writes[0] + 1):
        g = _graph()
        with monkeypatch.context() as m:
            cut = _cut_at(g, m, k)
            if not PARALLEL_WRITES:
                with pytest.raises(RuntimeError, match="connection lost"):
                    run(OPS[op](g))
            else:
                try:
                    run(OPS[op](g))
                except RuntimeError as exc:
                    assert "connection lost" in str(exc)
                else:
                    assert cut[0] < k, f"cut at write {k} of {writes[0]} did not fire"
                    assert _state(g) == want, f"uncut run {k} of {writes[0]}"
                    run(g.close())
                    continue
        run(OPS[op](g))
        assert _state(g) == want, f"cut at write {k} of {writes[0]}"
        run(g.close())


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store keeps the writes before a cut")
@pytest.mark.skipif(
    PARALLEL_WRITES, reason="the store runs independent writes concurrently, so a cut has no fixed place"
)
@pytest.mark.parametrize("ended", [False, True])
def test_a_merge_run_again_does_not_count_a_relation_it_already_moved(monkeypatch, ended):
    def merged(k):
        schema = {"relations": [{"type": "KNOWS", "to": {"types": ["Person"], "max_count": 2}}]}
        g = fresh_graph("moves", schema=schema, contradiction="supersede")
        for name in ("Ann", "Annie", "Bob", "Carl"):
            run(g.entities.create(name, "Person"))
        if ended:
            run(g.relations.create("person:ann", "KNOWS", "person:carl", event_time="2017-01-01"))
        run(g.relations.create("person:bob", "KNOWS", "person:carl", event_time="2020-01-01"))
        run(g.relations.create("person:annie", "KNOWS", "person:carl", event_time="2022-01-01"))
        with monkeypatch.context() as m:
            writes = _cut_at(g, m, k)
            with pytest.raises(RuntimeError, match="connection lost") if k else nullcontext():
                run(g.entities.merge("person:ann", "person:annie"))
        if k:
            run(g.entities.merge("person:ann", "person:annie"))
        left = sorted(r.from_entity for r in run(g.relations.list()).items)
        run(g.close())
        return writes[0], left

    writes, kept = merged(0)
    assert kept == ["person:ann", "person:bob"]
    for k in range(1, writes + 1):
        assert merged(k)[1] == kept, f"cut at write {k} of {writes}"


def _people():
    g = fresh_graph("moves")
    people = [{"type": "Person", "name": "Ann"}, {"type": "Employee", "name": "Ann"}, {"type": "Person", "name": "Bo"}]
    run(g.insert.facts({"entities": people}))
    return g


def test_a_cut_off_retype_finishes_while_an_identical_entity_it_did_not_write_conflicts(monkeypatch):
    probe = _people()
    with monkeypatch.context() as m:
        writes = _cut_at(probe, m, 0)
        run(probe.entities.retype("person:bo", "Employee"))
    if writes[0] < 3:
        pytest.skip("this store commits a retype in one transaction")
    g = _people()
    with monkeypatch.context() as m:
        cut = _cut_at(g, m, 3)
        if not PARALLEL_WRITES:
            with pytest.raises(RuntimeError, match="connection lost"):
                run(g.entities.retype("person:bo", "Employee"))
        else:
            try:
                run(g.entities.retype("person:bo", "Employee"))
            except RuntimeError as exc:
                assert "connection lost" in str(exc)
            else:
                assert cut[0] < 3
                return
    assert run(g.entities.retype("person:bo", "Employee")).old_id == "person:bo"
    with pytest.raises(ConflictError, match="employee:ann"):
        run(g.entities.retype("person:ann", "Employee"))
    assert run(g.entities.get("person:ann")) is not None


SUPPLIER = "Supplier"
OTHER_MOVES = {
    "merge": {
        "reverse": lambda g: g.entities.merge(WIDGETS, ACME),
        "absorbed elsewhere": lambda g: g.entities.merge(GLOBEX, WIDGETS),
        "survivor elsewhere": lambda g: g.entities.merge(GLOBEX, ACME),
        "retype absorbed": lambda g: g.entities.retype(WIDGETS, SUPPLIER),
        "retype survivor": lambda g: g.entities.retype(ACME, SUPPLIER),
        "rename type": lambda g: g.maintenance.rename_type("Company", SUPPLIER, kind="entity", dry_run=False),
    },
    "retype": {
        "merge old": lambda g: g.entities.merge(GLOBEX, WIDGETS),
        "merge into old": lambda g: g.entities.merge(WIDGETS, GLOBEX),
        "retype old": lambda g: g.entities.retype(WIDGETS, SUPPLIER),
        "retype new": lambda g: g.entities.retype("vendor:acme-widgets", SUPPLIER),
    },
}


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store keeps the writes before a cut")
@pytest.mark.skipif(PARALLEL_WRITES, reason="HydraDB runs independent writes concurrently, so a cut has no fixed place")
@pytest.mark.parametrize("op", sorted(OTHER_MOVES))
def test_a_different_move_waits_for_a_cut_off_one_which_an_insert_does_not_disturb(op, monkeypatch):
    g = _graph()
    run(OPS[op](g))
    want = _state(g)
    g = _graph()
    with monkeypatch.context() as m:
        _cut_at(g, m, 7)
        with pytest.raises(RuntimeError, match="connection lost"):
            run(OPS[op](g))
    run(g.insert.facts({"entities": [{"type": "Company", "name": "Acme Widgets", "properties": {"hq": "Oslo"}}]}))
    if op == "retype":
        run(g.entities.retype("vendor:acme-widgets", "Vendor"))
    target = ACME if op == "merge" else "vendor:acme-widgets"
    for name, other in OTHER_MOVES[op].items():
        with pytest.raises(ValidationError) as exc:
            run(other(g))
        assert exc.value.code == "unfinished_move", name
        assert f"{WIDGETS!r} has an unfinished {op} into {target!r}; run that {op} again" in str(exc.value), name
    run(OPS[op](g))
    *facts, evidence = _state(g)
    assert [target_id for target_id, source_id, _ in evidence if not source_id] == [target]
    assert (*facts, [row for row in evidence if row[1]]) == want


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store keeps the writes before a cut")
@pytest.mark.skipif(PARALLEL_WRITES, reason="HydraDB runs independent writes concurrently, so a cut has no fixed place")
def test_a_cut_off_merge_blocks_a_different_one_until_it_is_unmerged(monkeypatch):
    g = _graph()
    with monkeypatch.context() as m:
        _cut_at(g, m, 7)
        with pytest.raises(RuntimeError, match="connection lost"):
            run(OPS["merge"](g))
    [cut] = run(g.entities.merges(ACME)).items
    with pytest.raises(ValidationError, match="unfinished merge"):
        run(g.entities.merge(WIDGETS, ACME))
    run(g.entities.unmerge(cut.id))
    run(g.entities.merge(WIDGETS, ACME))
    assert run(g.relations.get("relation:supply")).to_entity == WIDGETS


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store keeps the writes before a cut")
@pytest.mark.skipif(PARALLEL_WRITES, reason="HydraDB runs independent writes concurrently, so a cut has no fixed place")
@pytest.mark.parametrize("op", ["merge", "retype"])
@pytest.mark.parametrize("filled_by", ["insert", "create"])
def test_filling_a_placeholder_keeps_its_unfinished_move(op, filled_by, monkeypatch):
    g = fresh_graph("moves")
    for name in ("Acme", "Globex"):
        run(g.entities.create(name, "Company"))
    run(g.relations.create(GLOBEX, "PARTNER_OF", WIDGETS, placeholders=True))
    with monkeypatch.context() as m:
        _cut_at(g, m, 6)
        with pytest.raises(RuntimeError, match="connection lost"):
            run(OPS[op](g))
    if filled_by == "insert":
        run(g.insert.facts({"entities": [{"type": "Company", "name": "Acme Widgets"}]}))
    else:
        run(g.entities.create("Acme Widgets", "Company"))
    with pytest.raises(ValidationError) as exc:
        run(g.entities.merge(GLOBEX, WIDGETS))
    assert exc.value.code == "unfinished_move"
    run(OPS[op](g))
    assert run(g.entities.get(WIDGETS)) is None


def _cut_after_mark(g, monkeypatch):
    real, marked = g.store.upsert_nodes, []

    async def write(ns, label, rows, **kwargs):
        if marked:
            raise RuntimeError("connection lost")
        marked.extend(eid for eid, props in rows if props.get("move_id"))
        return await real(ns, label, rows, **kwargs)

    monkeypatch.setattr(g.store, "upsert_nodes", write)


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store keeps the writes before a cut")
@pytest.mark.parametrize("op", ["merge", "retype"])
def test_a_move_cut_off_before_it_moved_anything_blocks_nothing(op, monkeypatch):
    g = _graph()
    if op == "merge":
        run(OPS[op](g))
        run(g.entities.create("Acme Widgets", "Company"))
    with monkeypatch.context() as m:
        _cut_after_mark(g, m)
        with pytest.raises(RuntimeError, match="connection lost"):
            run(OPS[op](g))
    if op == "retype":
        run(g.entities.create("Acme Widgets", "Vendor", properties={"by": "hand"}))
        with pytest.raises(ConflictError):
            run(OPS[op](g))
        assert run(g.entities.get("vendor:acme-widgets")).properties == {"by": "hand"}
    run(g.entities.merge(GLOBEX, WIDGETS))
    assert run(g.entities.get(WIDGETS)) is None
