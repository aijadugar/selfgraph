import inspect

from helpers import fresh_graph, run, utc

from selfgraph import Extraction


def _facts(*rows):
    """Build facts with one Thing per name and one relation per row.

    @param rows (tuple[str, str, str]): each relation as (from name, type, to name).
    @return (Extraction): the facts.
    """
    names = sorted({name for a, _, b in rows for name in (a, b)})
    return Extraction.model_validate(
        {
            "entities": [{"type": "Thing", "name": name} for name in names],
            "relations": [{"from_entity": f"thing:{a}", "type": t, "to_entity": f"thing:{b}"} for a, t, b in rows],
        }
    )


def _write(g, rows, *, restated, event_time):
    """Write facts as the whole of source "file" with its text unchanged, through the internal write path.

    @param g (SelfGraph): the graph.
    @param rows (list[tuple[str, str, str]]): the relations.
    @param restated (bool): whether the write restates the whole source.
    @param event_time (datetime): the default event time.
    @return (InsertResult): the insert result.
    """
    return run(
        g._apply_facts(
            _facts(*rows),
            source_id="file",
            parsed_text="ann's file",
            media_type="text/plain",
            metadata=None,
            default_event_time=event_time,
            replace_source=True,
            restated=restated,
        )
    )


def test_a_restated_source_retires_what_it_no_longer_produces():
    g = fresh_graph("restated")
    first = _write(g, [("ann", "CALLS", "bob"), ("ann", "CALLS", "cy")], restated=True, event_time=utc(2024))
    bob, cy = (r.id for r in first.relations)
    kept = _write(g, [("ann", "CALLS", "bob")], restated=False, event_time=utc(2025))
    assert kept.source_version == first.source_version
    assert kept.source_diff.model_dump() == {"kept": [bob], "added": [], "retired": []}
    assert run(g.relations.get(cy)).is_current
    second = _write(g, [("ann", "CALLS", "bob")], restated=True, event_time=utc(2025))
    assert second.source_version == first.source_version
    assert second.source_diff.model_dump() == {"kept": [bob], "added": [], "retired": [cy]}
    assert [(w.code, w.message) for w in second.warnings] == [
        ("fact_retired_by_source", f"relation {cy} was retired: source file no longer states it")
    ]
    [retired] = run(g.relations.versions(cy))
    assert (retired.is_current, retired.invalidated_at, retired.invalidated_by) == (
        False,
        utc(2025),
        second.source_version,
    )
    assert run(g.relations.get(bob)).is_current
    assert "ann -[CALLS]-> cy" not in run(g.retrieve("ann cy")).context
    assert "ann -[CALLS]-> cy" in run(g.retrieve("ann cy", as_of=utc(2024, 6))).context


def test_a_restated_source_keeps_what_other_support_keeps_current():
    g = fresh_graph("restated-kept")
    rows = [("ann", "CALLS", name) for name in ("bob", "cy", "dan", "eve", "fay")]
    bob, cy, dan, eve, fay = (r.id for r in _write(g, rows, restated=True, event_time=utc(2024)).relations)
    run(g.insert.facts(_facts(("ann", "CALLS", "cy")), source_id="other"))
    run(g.relations.update(dan, evidence=[{"source_id": "file"}]))
    run(g.relations.certify(eve, by="lead"))
    result = _write(g, rows[:1], restated=True, event_time=utc(2025))
    assert result.source_diff.model_dump() == {"kept": [bob], "added": [], "retired": [fay]}
    assert sorted(w.code for w in result.warnings) == ["certified_kept", "fact_retired_by_source"]
    assert [run(g.relations.get(rid)).is_current for rid in (cy, dan, eve)] == [True, True, True]
    assert run(g.relations.versions(fay))[0].invalidated_by == result.source_version


def test_replacing_a_source_rewrites_changed_source_counts_in_batches(monkeypatch):
    g = fresh_graph("restatedbatch")
    n = 200
    facts = {
        "entities": (
            [{"type": "Person", "name": f"Person {i}"} for i in range(n)]
            + [{"type": "Company", "name": f"Company {i}"} for i in range(n)]
        ),
        "relations": [
            {"from_entity": f"person:person-{i}", "type": "WORKS_AT", "to_entity": f"company:company-{i}"}
            for i in range(n)
        ],
    }
    run(g.insert.text("seed", source_id="doc", facts=facts))
    run(g.insert.text("seed again", source_id="doc2", facts=facts))
    calls = []
    edge_reads = []
    updates = []
    real = g.store.upsert_nodes
    real_edge = g.store.get_current_edge
    real_update = g.store.update_current_edge

    async def counting(*args, **kwargs):
        calls.append(1)
        return await real(*args, **kwargs)

    async def counting_edge(ns, rid):
        frame = inspect.currentframe()
        while frame is not None:
            if frame.f_code.co_name == "_write_source_counts":
                edge_reads.append(rid)
                break
            frame = frame.f_back
        return await real_edge(ns, rid)

    def counting_update(*args, **kwargs):
        updates.append(1)
        return real_update(*args, **kwargs)

    monkeypatch.setattr(g.store, "upsert_nodes", counting)
    monkeypatch.setattr(g.store, "get_current_edge", counting_edge)
    monkeypatch.setattr(g.store, "update_current_edge", counting_update)
    half = n // 2
    facts_v2 = {
        "entities": facts["entities"][:half] + facts["entities"][n : n + half],
        "relations": facts["relations"][:half],
    }
    run(g.insert.text("seed v2", source_id="doc", facts=facts_v2, replace_source=True))
    assert len(calls) <= 25
    assert edge_reads == []
    assert updates == []
    assert run(g.entities.get("person:person-150")).source_count == 1
    assert run(g.entities.get("person:person-50")).source_count == 2
    dropped = run(g.relations.list(from_entity="person:person-150", type="WORKS_AT")).items[0]
    kept = run(g.relations.list(from_entity="person:person-50", type="WORKS_AT")).items[0]
    assert dropped.source_count == 1
    assert kept.source_count == 2


def test_1605_a_fact_a_source_states_again_comes_back_over_another_sources_rival():
    schema = {"relations": [{"type": "WORKS_AT", "from": {"max_count": 1}}]}
    g = fresh_graph("restated-return", schema=schema, contradiction="supersede")
    entities = [{"type": "Person", "name": "Ann"}, *({"type": "Company", "name": n} for n in ("Globex", "Initech"))]

    def facts(company, stance, weight):
        return {
            "entities": entities,
            "relations": [
                {
                    "from_entity": "person:ann",
                    "type": "WORKS_AT",
                    "to_entity": f"company:{company}",
                    "properties": {} if weight is None else {"weight": weight},
                }
            ],
            "preferences": [
                {
                    "subject_entity": "person:ann",
                    "stance": stance,
                    "key": "vendor",
                    "value_entity": "company:globex",
                    "strength": weight,
                }
            ],
        }

    seen = []
    for source, text, stated in (
        ("hr", "list", facts("globex", "disinterest", 0.5)),
        ("note", "v1", facts("initech", "preference", None)),
        ("note", "v2", facts("globex", "disinterest", 0.9)),
        ("note", "v3", facts("initech", "preference", None)),
        ("log", "entry", facts("globex", "disinterest", None)),
    ):
        run(g.insert.text(text, source_id=source, facts=stated, replace_source=True))
        [relation] = run(g.relations.list()).items
        [preference] = run(g.preferences.list()).items
        seen.append((relation.to_entity, preference.stance))
    globex, initech = ("company:globex", "disinterest"), ("company:initech", "preference")
    assert seen == [globex, initech, globex, initech, ("company:initech", "disinterest")]


def test_1605_a_returned_fact_starts_again_when_its_stored_start_is_too_early():
    schema = {"relations": [{"type": "CALLS", "from": {"max_count": 1}}]}
    cases = {
        "other:bob note:cy note: note:bob note:cy third:cy note:bob": ["thing:bob"],
        "note:bob@2020 note:cy third:cy note:bob": ["thing:bob"],
        "note:bob@2020 note:cy note:bob": ["thing:bob"],
        "note:bob note:cy late:bob": ["thing:cy"],
    }
    seen = {}
    for steps in cases:
        g = fresh_graph("restated-start", schema=schema, contradiction="supersede")
        for i, step in enumerate(steps.split()):
            source, _, rest = step.partition(":")
            name, _, year = rest.partition("@")
            facts = _facts(*([("ann", "CALLS", name)] if name else []))
            when = utc(int(year)) if year else None
            run(g.insert.text(f"text {i}", source_id=source, facts=facts, event_time=when, replace_source=True))
        seen[steps] = [r.to_entity for r in run(g.relations.list()).items]
    assert seen == cases


def test_a_replacement_of_a_source_that_was_retired_and_came_back_returns_its_source_count():
    g = fresh_graph("restated-came-back")
    text = "Ann works at Acme."
    works = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}
    facts = {"entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}], "relations": [works]}
    run(g.insert.text(text, source_id="crm", facts=facts))
    run(g.sources.retire("crm"))
    run(g.insert.text(text, source_id="crm", facts=facts))
    led = {**facts, "relations": [{**works, "properties": {"role": "lead"}}]}
    result = run(g.insert.text(text, source_id="crm", facts=led, replace_source=True))
    assert [r.source_count for r in result.relations] == [1]
    assert [r.source_count for r in run(g.relations.list()).items] == [1]
