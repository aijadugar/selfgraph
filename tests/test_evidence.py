import pytest
from helpers import AUTO_COMMIT, HYDRADB, create_entities, employment_graph, fresh_graph, make_store, run, unique_ns

from selfgraph import EvidenceInput, Extraction, NotFoundError, SyncSelfGraph, ValidationError, relation_id

FACTS = {
    "entities": [{"type": "Person", "name": "Ada"}, {"type": "Company", "name": "Acme"}],
    "relations": [{"from_entity": "person:ada", "type": "WORKS_AT", "to_entity": "company:acme"}],
}
REL = relation_id("person:ada", "WORKS_AT", "company:acme")


def _all(page_fn, id):
    items, cursor = [], None
    while True:
        page = run(page_fn(id, cursor=cursor, limit=2))
        items.extend(page.items)
        if page.next_cursor is None:
            return items
        cursor = page.next_cursor


def _records(g):
    return run(g.store.match_nodes(g.namespace, "Evidence"))


def test_sources_counted_once_and_evidence_paginated():
    g = fresh_graph("ev")
    for i in range(5):
        res = run(g.insert.facts(FACTS, source_id=f"doc-{i}"))
    again = run(g.insert.facts(FACTS, source_id="doc-0"))
    assert [e.source_count for e in res.entities] == [5, 5]
    assert [e.source_count for e in again.entities] == [5, 5]
    assert again.relations[0].source_count == 5
    assert run(g.entities.get("person:ada")).source_count == 5
    evidence = _all(g.entities.evidence, "person:ada")
    assert sorted(e.source_id for e in evidence) == [f"doc-{i}" for i in range(5)]
    assert len(_all(g.relations.evidence, REL)) == 5
    assert len(_records(g)) == 15


def test_repeated_entity_in_one_insert_counts_its_source_once():
    g = fresh_graph("ev")
    res = run(
        g.insert.facts(
            {"entities": [{"type": "Person", "name": "Ada"}, {"type": "Person", "name": "Ada", "aliases": ["A"]}]},
            source_id="s",
        )
    )
    assert [e.source_count for e in res.entities] == [1]
    assert res.entities[0].aliases == ["A"]
    assert len(_all(g.entities.evidence, "person:ada")) == 1


def test_relation_update_adds_evidence_and_never_clears_it():
    g = fresh_graph("ev")
    run(g.insert.facts(FACTS, source_id="s1"))
    same = run(g.relations.update(REL, evidence=[EvidenceInput(source_id="s2", quote="works there")]))
    assert (same.revision, same.source_count) == (1, 2)
    moved = run(g.relations.update(REL, set_properties={"role": "CTO"}))
    assert (moved.revision, moved.source_count) == (2, 2)
    again = run(g.relations.update(REL, evidence=[EvidenceInput(source_id="s2", quote="works there")]))
    assert again.source_count == 2
    quotes = sorted((e.source_id, e.quote) for e in _all(g.relations.evidence, REL))
    assert quotes == [("s1", None), ("s2", "works there")]


def test_created_relation_records_its_evidence():
    g = fresh_graph("ev")
    create_entities(g, "Person:Ada", "Company:Acme")
    rel = run(
        g.relations.create(
            "person:ada",
            "WORKS_AT",
            "company:acme",
            evidence=[EvidenceInput(source_id="m", quote="a", start_offset=1, end_offset=2, confidence=0.5)],
        )
    )
    assert rel.source_count == 1
    [ev] = _all(g.relations.evidence, rel.id)
    assert (ev.source_id, ev.source_version, ev.quote, ev.start_offset, ev.end_offset, ev.confidence) == (
        "m",
        "m:manual",
        "a",
        1,
        2,
        0.5,
    )


def test_deletes_cascade_to_evidence():
    g = fresh_graph("ev")
    run(g.insert.facts(FACTS, source_id="s1"))
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Bob"}]}, source_id="s1"))
    run(g.relations.delete(REL))
    assert len(_records(g)) == 3
    run(g.insert.facts(FACTS, source_id="s2"))
    run(g.entities.delete("person:ada"))
    remaining = {(r["target_id"], r["source_id"]) for r in _records(g)}
    assert remaining == {("company:acme", "s1"), ("company:acme", "s2"), ("person:bob", "s1")}


def test_evidence_for_another_source_keeps_its_own_version():
    g = fresh_graph("ev")
    facts = Extraction.model_validate(
        {
            "entities": [{"type": "Person", "name": "A"}, {"type": "Person", "name": "B"}],
            "relations": [{"from_entity": "person:a", "type": "KNOWS", "to_entity": "person:b"}],
        }
    )
    facts.relations[0].evidence = [
        EvidenceInput(source_id="doc1", quote="other"),
        EvidenceInput(source_id="src1", quote="own"),
    ]
    res = run(g.insert.facts(facts, source_id="src1"))
    rid = res.relations[0].id
    by_quote = {e.quote: e for e in run(g.relations.evidence(rid)).items}
    assert by_quote["other"].source_version == "doc1:manual"
    assert by_quote["own"].source_version == res.source_version
    plain = run(g.insert.facts(facts))
    assert plain.relations[0].source_count == 2
    items = run(g.relations.evidence(rid)).items
    assert [e.source_version for e in items if e.source_id == "doc1"] == ["doc1:manual"]


def test_evidence_of_unknown_object_raises():
    g = fresh_graph("ev")
    with pytest.raises(NotFoundError):
        run(g.entities.evidence("person:nobody"))
    with pytest.raises(NotFoundError):
        run(g.relations.evidence("relation:nothing"))
    run(g.entities.create("Ada", "Person"))
    assert run(g.entities.evidence("person:ada")).items == []


def test_evidence_cursor_does_not_hide_an_unknown_object():
    g = fresh_graph("ev_cursor")
    for page_fn in (g.entities.evidence, g.relations.evidence):
        missing = "person:nobody" if page_fn is g.entities.evidence else "relation:nothing"
        with pytest.raises(NotFoundError) as exc:
            run(page_fn(missing, cursor="NTA="))
        assert exc.value.code == "not_found"
        assert missing in str(exc.value)


@pytest.mark.parametrize("how", ["retired", "replaced"])
def test_evidence_of_a_withdrawn_source_is_marked(how):
    g = fresh_graph("ev-withdrawn")
    run(g.insert.facts(FACTS, source_id="wiki"))
    run(g.insert.text("Ada works at Acme.", source_id="note", facts=FACTS))
    run(g.relations.update(REL, evidence=[EvidenceInput(source_id="hand", quote="Ada is at Acme")]))
    if how == "retired":
        run(g.sources.retire("note"))
    else:
        run(g.insert.text("Ada left.", source_id="note", facts={}, replace_source=True))
    for listed in (g.relations.evidence(REL), g.entities.evidence("person:ada")):
        marks = {e.source_id: e.is_current for e in run(listed).items}
        assert (marks["wiki"], marks["note"], marks.get("hand", True)) == (True, False, True)


def test_sync_client_lists_evidence():
    with SyncSelfGraph(store=make_store(), namespace=unique_ns("ev")) as g:
        g.insert.facts(FACTS, source_id="s1")
        page = g.entities.evidence("person:ada")
        assert [e.source_id for e in page.items] == ["s1"]
        assert page.next_cursor is None


@pytest.mark.skipif(not HYDRADB, reason="the per-document size limit this guards is HydraDB's")
def test_entity_from_300_sources_still_writes_on_hydradb():
    g = fresh_graph("ev")
    for i in range(300):
        res = run(g.insert.facts({"entities": [{"type": "Person", "name": "Ada"}]}, source_id=f"src-{i}"))
    assert res.entities[0].source_count == 300
    assert run(g.entities.get("person:ada")).source_count == 300
    page = run(g.entities.evidence("person:ada", limit=1000))
    assert len(page.items) == 300 and page.next_cursor is None


def test_relation_evidence_accepts_dicts_and_rejects_bad_offsets():
    g = fresh_graph("evdict")
    run(g.insert.facts(FACTS))
    rel = run(g.relations.update(REL, evidence=[{"source_id": "m", "start_offset": 0, "end_offset": 3}]))
    assert [(e.source_id, e.start_offset, e.end_offset) for e in run(g.relations.evidence(rel.id)).items] == [
        ("m", 0, 3)
    ]
    for bad, message in (
        ({"start_offset": -1}, "evidence start_offset cannot be negative, got -1"),
        ({"end_offset": -2}, "evidence end_offset cannot be negative, got -2"),
        ({"start_offset": 5, "end_offset": 2}, "evidence start_offset 5 is greater than end_offset 2"),
        ({"confidence": 1.5}, "evidence confidence must be between 0 and 1, got 1.5"),
        ({"confidence": -0.5}, "evidence confidence must be between 0 and 1, got -0.5"),
    ):
        with pytest.raises(ValidationError, match=f"^{message}$"):
            run(g.relations.create("person:ada", "KNOWS", "company:acme", evidence=[{"source_id": "m", **bad}]))
        with pytest.raises(ValidationError, match=f"^{message}$"):
            run(g.relations.update(REL, evidence=[EvidenceInput(source_id="m", **bad)]))
    with pytest.raises(ValidationError, match="^evidence confidence must be between 0 and 1, got 1.5$"):
        run(g.relations.update(REL, evidence=[EvidenceInput.model_construct(source_id="m", confidence=1.5)]))


def test_relation_evidence_for_the_inserted_source_replaces_the_bare_record():
    g = fresh_graph("ev")
    rel = dict(FACTS["relations"][0], evidence=[{"source_id": "doc", "quote": "Ada works at Acme"}])
    res = run(g.insert.facts({**FACTS, "relations": [rel]}, source_id="doc"))
    [ev] = run(g.relations.evidence(REL)).items
    assert (ev.source_id, ev.source_version, ev.quote) == ("doc", res.source_version, "Ada works at Acme")
    assert len(run(g.entities.evidence("person:ada")).items) == 1
    other = dict(rel, evidence=[{"source_id": "elsewhere", "quote": "q"}])
    run(g.insert.facts({**FACTS, "relations": [other]}, source_id="doc2"))
    assert sorted(e.source_id for e in run(g.relations.evidence(REL)).items) == ["doc", "doc2", "elsewhere"]


def _fail_next_evidence_write(g, monkeypatch):
    """Make the next write of evidence records fail, as a dropped connection does, and leave later writes alone.

    @param g (SelfGraph): the graph on an auto-commit store.
    @param monkeypatch (Any): the pytest monkeypatch fixture.
    @return (None): nothing.
    """
    original = g.store.upsert_nodes

    async def fail(ns, label, rows, **kw):
        """Write a batch of nodes, failing the first evidence one.

        @param ns (str): namespace.
        @param label (str): node label.
        @param rows (list): the rows to write.
        @param kw (Any): the store's other options.
        @return (None): nothing.
        """
        if label == "Evidence":
            monkeypatch.setattr(g.store, "upsert_nodes", original)
            raise RuntimeError("connection lost")
        return await original(ns, label, rows, **kw)

    monkeypatch.setattr(g.store, "upsert_nodes", fail)


_RETRY_GAP = "only an auto-commit store leaves the gap between the count and the evidence"


@pytest.mark.skipif(not AUTO_COMMIT, reason=_RETRY_GAP)
@pytest.mark.parametrize("earlier", [0, 1, 2, 17])
def test_an_insert_retried_after_its_evidence_write_failed_counts_each_source_once(monkeypatch, earlier):
    g = fresh_graph("ev")
    for i in range(earlier):
        run(g.insert.facts(FACTS, source_id=f"earlier-{i}"))
    _fail_next_evidence_write(g, monkeypatch)
    with pytest.raises(RuntimeError, match="connection lost"):
        run(g.insert.facts(FACTS, source_id="retried"))
    retried = run(g.insert.facts(FACTS, source_id="retried"))
    expected = earlier + 1
    assert [e.source_count for e in retried.entities] == [expected, expected]
    assert [r.source_count for r in retried.relations] == [expected]
    assert run(g.entities.get("person:ada")).source_count == expected
    assert run(g.relations.get(REL)).source_count == expected
    assert len(_all(g.entities.evidence, "person:ada")) == expected
    assert len(_all(g.relations.evidence, REL)) == expected


@pytest.mark.skipif(not AUTO_COMMIT, reason=_RETRY_GAP)
@pytest.mark.parametrize("earlier", [0, 2, 17])
def test_a_relation_only_insert_retried_after_its_evidence_write_failed_counts_each_source_once(monkeypatch, earlier):
    g = fresh_graph("ev")
    run(g.insert.facts(FACTS, source_id="base"))
    for i in range(earlier):
        run(g.insert.facts({"relations": FACTS["relations"]}, source_id=f"earlier-{i}"))
    _fail_next_evidence_write(g, monkeypatch)
    with pytest.raises(RuntimeError, match="connection lost"):
        run(g.insert.facts({"relations": FACTS["relations"]}, source_id="retried"))
    retried = run(g.insert.facts({"relations": FACTS["relations"]}, source_id="retried"))
    expected = earlier + 2
    assert [r.source_count for r in retried.relations] == [expected]
    assert run(g.relations.get(REL)).source_count == expected
    assert len(_all(g.relations.evidence, REL)) == expected
    assert run(g.entities.get("person:ada")).source_count == 1


@pytest.mark.skipif(not AUTO_COMMIT, reason=_RETRY_GAP)
def test_a_relation_update_retried_after_its_evidence_write_failed_counts_each_source_once(monkeypatch):
    g = fresh_graph("ev")
    run(g.insert.facts(FACTS, source_id="s1"))
    evidence = [EvidenceInput(source_id="s2", quote="works there")]
    _fail_next_evidence_write(g, monkeypatch)
    with pytest.raises(RuntimeError, match="connection lost"):
        run(g.relations.update(REL, evidence=evidence))
    retried = run(g.relations.update(REL, evidence=evidence))
    assert retried.source_count == 2
    assert run(g.relations.get(REL)).source_count == 2
    assert len(_all(g.relations.evidence, REL)) == 2


def _witness_count(g, target):
    """The count a target's source count witness holds.

    @param g (SelfGraph): the graph.
    @param target (str): the entity or relation id.
    @return (int | None): the witness count, or None without a witness.
    """
    rows = run(g.store.match_nodes(g.namespace, "SourceCountWitness", equals={"target_id": target}))
    return rows[0]["count"] if rows else None


def _evidence_rows_read(g, monkeypatch, write):
    """Run one write and count the Evidence rows it reads.

    @param g (SelfGraph): the graph.
    @param monkeypatch (Any): the pytest monkeypatch fixture.
    @param write (Coroutine): the write to run.
    @return (int): the Evidence rows its reads returned.
    """
    real, rows = g.store.match_nodes, []

    async def counted(ns, label, *args, **kwargs):
        """Read nodes, counting the Evidence rows returned.

        @param ns (str): namespace.
        @param label (str): node label.
        @param args (Any): the store's other arguments.
        @param kwargs (Any): the store's other options.
        @return (list[dict]): the rows.
        """
        found = await real(ns, label, *args, **kwargs)
        if label == "Evidence":
            rows.append(len(found))
        return found

    monkeypatch.setattr(g.store, "match_nodes", counted)
    run(write)
    monkeypatch.setattr(g.store, "match_nodes", real)
    return sum(rows)


def test_an_insert_naming_a_known_entity_or_relation_reads_evidence_that_does_not_grow_with_its_mentions(monkeypatch):
    g = fresh_graph("ev")

    def mention(name):
        person = f"person:{name.lower()}"
        return {
            "entities": [{"type": "Person", "name": name}, {"type": "Company", "name": "Acme"}],
            "relations": [{"from_entity": person, "type": "WORKS_AT", "to_entity": "company:acme"}],
        }

    reads, written = [], 0
    for mentions in (20, 40):
        while written < mentions:
            run(g.insert.facts(mention(f"P{written}"), source_id=f"s{written}"))
            run(g.insert.facts(FACTS, source_id=f"s{written}"))
            written += 1
        probe = f"probe{mentions}"
        hub = _evidence_rows_read(g, monkeypatch, g.insert.facts(mention(f"Probe{mentions}"), source_id=probe))
        same = _evidence_rows_read(g, monkeypatch, g.insert.facts(FACTS, source_id=probe))
        reads.append((hub, same))
        assert run(g.entities.get("company:acme")).source_count == mentions + len(reads)
        assert run(g.relations.get(REL)).source_count == mentions + len(reads)
        assert len(_all(g.relations.evidence, REL)) == mentions + len(reads)
    assert reads[0] == reads[1]
    assert run(g.store.match_nodes(g.namespace, "SourceCountWitness")) != []
    run(g.drop_namespace())
    assert run(g.store.match_nodes(g.namespace, "SourceCountWitness")) == []


def test_a_widely_stated_relation_retired_then_stated_again_counts_only_its_live_sources():
    g = employment_graph("ev", contradiction="supersede")
    rid = relation_id("person:ann", "WORKS_AT", "company:acme")

    def works(company):
        return {"relations": [{"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": f"company:{company}"}]}

    for i in range(17):
        run(g.insert.facts(works("acme"), source_id=f"s{i}", event_time="2020-01-01"))
    run(g.insert.facts(works("globex"), source_id="g", event_time="2021-01-01"))
    assert run(g.relations.get(rid)) is None
    run(g.sources.retire("s0"))
    run(g.insert.facts(works("acme"), source_id="back", event_time="2022-01-01"))
    current = run(g.relations.get(rid))
    assert (current.is_current, current.source_count) == (True, 17)
    assert _witness_count(g, rid) == 17


def test_a_write_that_adds_many_evidence_records_stores_no_witness_and_the_next_count_is_exact():
    g = fresh_graph("ev")
    create_entities(g, "Person:Ada", "Company:Acme")
    evidence = [EvidenceInput(source_id=f"s{i % 20}", quote=f"line {i}") for i in range(300)]
    rel = run(g.relations.create("person:ada", "WORKS_AT", "company:acme", evidence=evidence))
    assert rel.source_count == 20
    assert run(g.store.match_nodes(g.namespace, "SourceCountWitness")) == []
    run(g.insert.facts(FACTS, source_id="later"))
    assert run(g.relations.get(REL)).source_count == 21
    assert _witness_count(g, REL) == 21


def _company(name):
    return {"entities": [{"type": "Company", "name": name}]}


def test_an_unmerge_of_a_widely_stated_entity_leaves_the_next_insert_counting_only_live_sources():
    g = fresh_graph("ev")
    for i in range(17):
        run(g.insert.facts(_company("Globex"), source_id=f"g{i}"))
    run(g.insert.facts(_company("Acme"), source_id="a"))
    run(g.entities.merge("company:acme", "company:globex"))
    run(g.sources.retire("g3"))
    run(g.entities.unmerge(run(g.entities.merges("company:acme")).items[0].id))
    run(g.insert.facts(_company("Globex"), source_id="g100"))
    assert run(g.entities.get("company:globex")).source_count == 17


def test_an_unmerge_leaves_the_next_insert_naming_a_widely_stated_survivor_counting_only_live_sources():
    g = fresh_graph("ev")
    for i in range(17):
        run(g.insert.facts(_company("Acme"), source_id=f"a{i}"))
    run(g.insert.facts(_company("Globex"), source_id="g"))
    run(g.entities.merge("company:acme", "company:globex"))
    run(g.sources.retire("a3"))
    run(g.insert.facts(_company("Acme"), source_id="a100"))
    run(g.entities.unmerge(run(g.entities.merges("company:acme")).items[0].id))
    run(g.insert.facts(_company("Acme"), source_id="a101"))
    assert run(g.entities.get("company:acme")).source_count == 18
