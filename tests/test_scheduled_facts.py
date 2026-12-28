from datetime import datetime, timedelta, timezone

from helpers import RELATION_EDGE, WORKS_AT_SPEC, employment_graph, fresh_graph, run, skip_without_cypher, works_at

from selfgraph import SelfGraph, _ops
from selfgraph._cypher_guard import cypher_writes
from selfgraph.runtime import to_jsonable

AHEAD = datetime.now(timezone.utc) + timedelta(days=30)


def scheduled():
    g = employment_graph("schedfact", contradiction="supersede")
    run(g.insert.facts({"relations": [works_at("acme", 2020)]}))
    g.globex = run(g.insert.facts({"relations": [works_at("globex", event_time=AHEAD.isoformat())]})).relations[0]
    return g


def reads(g, as_of=None):
    at = {} if as_of is None else {"as_of": as_of}
    listed = [r.to_entity for r in run(g.relations.list(from_entity="person:ann")).items]
    near = [r.to_entity for r in run(g.neighbors("person:ann", **at)).relations]
    found = to_jsonable(run(g.retrieve("Ann Acme Globex Initech", **at)).subgraph)
    return listed, near, found


def test_default_reads_match_as_of_now_before_and_after_a_scheduled_relation_takes_effect(monkeypatch):
    g = scheduled()
    listed, near, found = reads(g)
    assert listed == near == ["company:acme"]
    assert found == reads(g, datetime.now(timezone.utc))[2]
    assert run(g.relations.get(g.globex.id)) is None
    run(g.insert.facts({"entities": [{"type": "Company", "name": "Initech"}], "relations": [works_at("initech")]}))
    listed, near, found = reads(g)
    assert listed == near == ["company:initech"]
    assert found == reads(g, datetime.now(timezone.utc))[2]
    later = AHEAD + timedelta(hours=2)
    monkeypatch.setattr(_ops, "now", lambda: later)
    listed, near, found = reads(g)
    assert listed == near == ["company:globex"]
    assert found == reads(g, later)[2]


def test_a_repeated_default_read_reads_no_scheduled_versions_and_returns_copies_of_the_kept_ones(monkeypatch):
    g = fresh_graph("schedfact")
    people = [
        {"id": "person:ann", "type": "Person", "name": "Ann"},
        {"id": "company:acme", "type": "Company", "name": "Acme"},
    ]
    run(g.insert.facts({"entities": people, "relations": [works_at("acme", 2020)]}))
    real = g.store.edge_versions
    for n in (5, 40):
        ids = [f"{n}x{i}" for i in range(n)]
        laws = [{"id": f"law:l{i}", "type": "Law", "name": f"L{i}"} for i in ids]
        rates = [{"id": f"rate:r{i}", "type": "Rate", "name": f"R{i}"} for i in ids]
        sets = [
            {"type": "SETS", "from_entity": f"law:l{i}", "to_entity": f"rate:r{i}", "event_time": AHEAD} for i in ids
        ]
        run(g.insert.facts({"entities": laws + rates, "relations": sets}))
        assert [r.to_entity for r in run(g.relations.list(from_entity="person:ann")).items] == ["company:acme"]
        read = []

        async def counting(ns, from_label, to_label, rids, read=read):
            read.extend(rids)
            return await real(ns, from_label, to_label, rids)

        monkeypatch.setattr(g.store, "edge_versions", counting)
        listed = [r.to_entity for r in run(g.relations.list(from_entity="person:ann")).items]
        monkeypatch.setattr(g.store, "edge_versions", real)
        assert (listed, read) == (["company:acme"], [])
    g = scheduled()
    first = run(g.relations.list(from_entity="person:ann")).items[0]
    first.properties["note"] = "edited"
    first.to_entity = "company:edited"
    again = run(g.relations.list(from_entity="person:ann")).items[0]
    assert (again.to_entity, again.properties.get("note")) == ("company:acme", None)


def stances():
    g = fresh_graph("schedfact")
    run(g.entities.create("Ann", "Person"))
    run(g.entities.create("Tea", "Drink"))
    stance = {"subject_entity": "person:ann", "key": "drink", "value_entity": "drink:tea"}
    g.liked = run(g.preferences.create(**stance, stance="preference"))
    g.avoid = run(g.preferences.create(**stance, stance="disinterest", event_time=AHEAD))
    return g


def test_a_scheduled_preference_leaves_the_one_it_displaces_current():
    g = stances()
    assert [p.stance for p in run(g.preferences.list("person:ann")).items] == ["preference"]
    assert run(g.preferences.get(g.avoid.id)) is None


def test_writes_take_the_version_reads_show_and_keep_its_scheduled_end(monkeypatch):
    g = scheduled()
    acme = run(g.relations.list(from_entity="person:ann")).items[0]
    updated = run(g.relations.update(acme.id, set_properties={"role": "cto"}))
    assert (updated.is_current, updated.invalidated_by, updated.invalidated_at) == (False, g.globex.id, AHEAD)
    run(g.relations.certify(acme.id, by="reviewer"))
    shown = run(g.relations.get(acme.id))
    assert (shown.properties, shown.certified_by) == ({"role": "cto"}, "reviewer")
    run(g.relations.update(g.globex.id, set_properties={"role": "ceo"}))
    assert run(g.relations.get(g.globex.id)) is None
    p = stances()
    run(p.preferences.update(p.liked.id, strength=0.5))
    assert [(x.stance, x.strength) for x in run(p.preferences.list("person:ann")).items] == [("preference", 0.5)]
    later = AHEAD + timedelta(hours=2)
    monkeypatch.setattr(_ops, "now", lambda: later)
    assert [r.properties for r in run(g.relations.list(from_entity="person:ann")).items] == [{"role": "ceo"}]
    assert [x.stance for x in run(p.preferences.list("person:ann")).items] == ["disinterest"]


def test_writes_to_an_id_with_a_scheduled_revision_change_the_version_reads_show_and_the_scheduled_one(monkeypatch):
    g = employment_graph("schedfact", contradiction="supersede")
    run(g.insert.facts({"relations": [works_at("acme", 2020, properties={"title": "eng"})]}))
    later = works_at("acme", properties={"title": "senior"}, event_time=AHEAD.isoformat())
    rid = run(g.insert.facts({"relations": [later]})).relations[0].id
    updated = run(g.relations.update(rid, set_properties={"team": "infra"}))
    certified = run(g.relations.certify(rid, by="reviewer"))
    shown = run(g.relations.get(rid))
    assert updated.properties == certified.properties == shown.properties == {"title": "eng", "team": "infra"}
    assert shown.certified_by == "reviewer"
    run(g.entities.create("Tea", "Company"))
    stance = {"subject_entity": "person:ann", "key": "drink", "value_entity": "company:tea"}
    pid = run(g.preferences.create(**stance, strength=0.5)).id
    run(g.preferences.update(pid, strength=0.7, event_time=AHEAD))
    run(g.preferences.update(pid, properties={"cup": "big"}))
    liked = run(g.preferences.get(pid))
    assert (liked.strength, liked.properties) == (0.5, {"cup": "big"})
    monkeypatch.setattr(_ops, "now", lambda: AHEAD + timedelta(hours=2))
    shown = run(g.relations.get(rid))
    assert (shown.properties, shown.certified_by) == ({"title": "senior", "team": "infra"}, "reviewer")
    liked = run(g.preferences.get(pid))
    assert (liked.strength, liked.properties) == (0.7, {"cup": "big"})


def test_merge_keeps_the_relation_and_preference_a_scheduled_fact_displaces_until_its_time(monkeypatch):
    g = employment_graph("schedfact", contradiction="supersede")
    run(g.entities.create("Annie", "Person"))
    run(g.insert.facts({"relations": [works_at("acme", 2020, person="annie")]}))
    run(g.insert.facts({"relations": [works_at("globex", person="annie", event_time=AHEAD.isoformat())]}))
    stance = {"subject_entity": "person:annie", "key": "employer", "value_entity": "company:acme"}
    run(g.preferences.create(**stance))
    run(g.preferences.create(**stance, stance="disinterest", event_time=AHEAD))
    run(g.entities.merge("person:ann", "person:annie"))

    def shown():
        relations = [r.to_entity for r in run(g.relations.list(from_entity="person:ann")).items]
        return relations, [p.stance for p in run(g.preferences.list("person:ann")).items]

    assert shown() == (["company:acme"], ["preference"])
    monkeypatch.setattr(_ops, "now", lambda: AHEAD + timedelta(hours=2))
    assert shown() == (["company:globex"], ["disinterest"])


def test_export_keeps_the_stored_timeline_so_an_insert_schedules_it_again():
    g = scheduled()
    doc = run(g.export_facts())
    assert [r.to_entity for r in doc.relations] == ["company:globex"]
    h = fresh_graph("schedfact", schema=WORKS_AT_SPEC, contradiction="supersede")
    run(h.insert.facts(doc))
    assert run(h.relations.get(g.globex.id)) is None
    near = run(h.neighbors("person:ann", as_of=AHEAD + timedelta(hours=2))).relations
    assert [r.to_entity for r in near] == ["company:globex"]


def test_default_list_pages_by_id_over_current_versions_with_the_scheduled_ones_swapped_in():
    g = scheduled()
    people = [f"P{i}" for i in range(6)]
    run(g.insert.facts({"entities": [{"type": "Person", "name": n} for n in people]}))
    rels = run(g.insert.facts({"relations": [works_at("acme", 2020, person=n.lower()) for n in people]})).relations
    run(g.relations.update(rels[2].id, event_time=AHEAD))
    want = run(_ops.relations_as_of(g.store, g.namespace, _ops.AsOf(datetime.now(timezone.utc))))
    reads = []
    store_match = g.store.match_edges

    async def match_edges(*args, **kwargs):
        reads.append(kwargs.get("current_only"))
        return await store_match(*args, **kwargs)

    g.store.match_edges = match_edges
    got, cursor = [], None
    while True:
        page = run(g.relations.list(limit=2, cursor=cursor))
        got += page.items
        if (cursor := page.next_cursor) is None:
            break
    assert [(r.id, r.revision) for r in got] == [(r.id, r.revision) for r in want]
    assert rels[2].id in [r.id for r in got] and g.globex.id not in [r.id for r in got]
    assert reads and all(reads)


def test_prune_keeps_the_entities_of_a_scheduled_preference():
    g = stances()
    run(g.maintenance.prune(older_than=datetime.now(timezone.utc), dry_run=False))
    assert run(g.entities.get("person:ann")) is not None and run(g.entities.get("drink:tea")) is not None
    assert [p.stance for p in run(g.preferences.list("person:ann")).items] == ["preference"]


def test_prune_keeps_a_scheduled_relation_and_the_one_it_displaces():
    g = scheduled()
    ids = [r.id for r in run(g.relations.list(include_invalidated=True)).items] + [g.globex.id]
    before = {rid: len(run(g.relations.versions(rid))) for rid in ids}
    now = datetime.now(timezone.utc)
    run(g.maintenance.prune(orphaned=True, older_than=now, retired_before=now, dry_run=False))
    run(g.maintenance.prune(older_than=now, dry_run=False))
    assert {rid: len(run(g.relations.versions(rid))) for rid in before} == before
    assert [r.to_entity for r in run(g.relations.list(from_entity="person:ann")).items] == ["company:acme"]


def test_facts_scheduled_on_many_days_take_effect_on_their_day_and_passed_months_are_cleared(monkeypatch):
    g = fresh_graph("schedfact")
    start = datetime.now(timezone.utc).replace(hour=12, minute=0, second=0, microsecond=0) + timedelta(days=1)
    run(g.insert.facts({"entities": [{"type": "Thing", "name": f"T{i}", "id": f"thing:t{i}"} for i in range(102)]}))
    due = {}
    for i in range(100):
        made = run(g.relations.create("thing:t100", "DUE", f"thing:t{i}", event_time=start + timedelta(days=i // 2)))
        due[made.id] = i // 2
    stored = {n["id"]: n for n in run(g.store.match_nodes(g.namespace, "GraphSchedule", limit=500))}
    assert len(stored) > 2 and len(stored["GraphSchedule"]) < 10
    for day in (None, 0, 17, 49):
        if day is not None:
            at = start + timedelta(days=day, hours=1)
            monkeypatch.setattr(_ops, "now", lambda at=at: at)
        shown = {r.id for r in run(g.relations.list(from_entity="thing:t100", limit=200)).items}
        assert shown == {rid for rid, d in due.items() if day is not None and d <= day}
    later = start + timedelta(days=80)
    monkeypatch.setattr(_ops, "now", lambda: later)
    run(g.relations.create("thing:t100", "DUE", "thing:t101", event_time=later + timedelta(days=1)))
    assert [n["id"] for n in run(g.store.match_nodes(g.namespace, "GraphSchedule", limit=500))] == ["GraphSchedule"]


def test_scheduled_preferences_are_read_in_batches_not_one_query_each(monkeypatch):
    g = fresh_graph("schedfact")
    run(g.entities.create("Ann", "Person"))
    for i in range(20):
        run(g.entities.create(f"Drink{i}", "Drink"))
        run(
            g.preferences.create(
                subject_entity="person:ann",
                key=f"drink{i}",
                value_entity=f"drink:drink{i}",
                stance="disinterest",
                event_time=AHEAD,
            )
        )
    calls = []
    real = g.store.list_edge_versions

    async def counting(ns, eid):
        calls.append(eid)
        return await real(ns, eid)

    monkeypatch.setattr(g.store, "list_edge_versions", counting)
    assert run(g.preferences.list("person:ann")).items == []
    assert calls == []
    run(g.close())


@skip_without_cypher
def test_a_raw_cypher_write_drops_the_schedule_another_graph_kept():
    g1 = scheduled()
    g2 = SelfGraph(g1.store, namespace=g1.namespace)
    assert [r.to_entity for r in run(g1.relations.list(from_entity="person:ann")).items] == ["company:acme"]
    rel = f"r:{RELATION_EDGE}" if RELATION_EDGE else "r"
    token = run(_ops.write_generation(g1.store, g1.namespace))
    run(g2.run_cypher(f"MATCH (a)-[{rel}]->(b) WHERE r.ns = $ns RETURN count(*) AS n", {"ns": g1.namespace}))
    assert run(_ops.write_generation(g1.store, g1.namespace)) == token
    run(g2.run_cypher(f"MATCH (a)-[{rel}]->(b) WHERE r.ns = $ns DELETE r", {"ns": g1.namespace}))
    for g in (g2, g1):
        assert run(g.relations.list(from_entity="person:ann")).items == []


def test_cypher_writes_reads_clauses_not_names():
    for query in (
        "CREATE (n)",
        "match (n) set n.a = 1",
        "MATCH (n)DETACH DELETE n",
        "MERGE (n) RETURN n",
        "MATCH (set) SET set.a = 1",
        "MATCH (n) WITH * CREATE (m)",
        "UNWIND [1] AS x CREATE(:T {id: x})",
        "MATCH (n) FOREACH (x IN [1] | SET n.a = x)",
        "MATCH (n) SET `n`.a = 1",
        "MATCH (create) DELETE create",
        "CALL { CREATE (n) } RETURN 1",
        "DROP TABLE T",
    ):
        assert cypher_writes(query), query
    for query in (
        "MATCH (n:Set) RETURN n.delete, $create",
        "MATCH (n {set: 1}) RETURN 'DELETE' // DROP",
        "RETURN 1 AS `merge`",
        "MATCH (n) RETURN n.created",
        "MATCH (set) RETURN set",
        "MATCH (set) RETURN count(set) AS c",
        "MATCH (n) RETURN n.name AS create ORDER BY create LIMIT 5",
        "MATCH (n), (set) WHERE set IS NOT NULL AND n.a = set.a RETURN DISTINCT set ORDER BY n.a",
        "UNWIND [1] AS delete RETURN delete + 1 AS remove",
        "MATCH (a)-[set:R]->(b) WITH set MATCH (c) RETURN c",
    ):
        assert not cypher_writes(query), query
