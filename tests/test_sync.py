import pytest
from helpers import AUTO_COMMIT, FakeLLM, extracting_llm, fresh_graph, new_graph, run

from selfgraph import EntityInput, Extraction, ExtractionError, RelationInput, ValidationError, _ops


class CountingExtractor:
    def __init__(self) -> None:
        self.calls = 0

    async def extract(self, document):
        """Count the call and read one "from TYPE to" relation per line, between Thing entities.

        @param document (ParsedDocument): the text.
        @return (Extraction): the entities and relations.
        """
        self.calls += 1
        entities, relations = {}, []
        for line in document.text.splitlines():
            a, rtype, b = line.split()
            for name in (a, b):
                entities[name] = EntityInput(type="Thing", name=name)
            relations.append(RelationInput(from_entity=f"thing:{a}", type=rtype, to_entity=f"thing:{b}"))
        return Extraction(entities=list(entities.values()), relations=relations)


def statuses(result):
    return {s.source_id: s.status for s in result.sources}


def test_second_sync_of_the_same_text_extracts_and_writes_nothing():
    counter = CountingExtractor()
    g = fresh_graph("sync", extractor=counter)
    sources = {"a.md": "ann KNOWS bob", "b.md": "bob WORKS_AT acme"}
    first = run(g.insert.sync(sources))
    assert statuses(first) == {"a.md": "added", "b.md": "added"}
    assert counter.calls == 2
    added = first.sources[0]
    assert added.source_version == added.result.source_version
    assert added.source_diff == added.result.source_diff and len(added.source_diff.added) == 1
    second = run(g.insert.sync(sources))
    assert statuses(second) == {"a.md": "unchanged", "b.md": "unchanged"}
    assert counter.calls == 2
    assert [(s.source_version, s.source_diff, s.result) for s in second.sources] == [
        (s.source_version, None, None) for s in first.sources
    ]
    assert second.warnings == []
    diff = run(g.diff(first.sources[1].result.created_at))
    assert (diff.entities_created, diff.relations_added, diff.relations_revised, diff.relations_retired) == (
        [],
        [],
        [],
        [],
    )


def test_an_edited_source_updates_and_retires_what_it_no_longer_says():
    counter = CountingExtractor()
    g = fresh_graph("sync-edit", extractor=counter)
    first = run(g.insert.sync({"a.md": "ann KNOWS bob\nann WORKS_AT acme", "b.md": "bob LIKES tea"}))
    knows, works = (r.id for r in first.sources[0].result.relations)
    edited = run(g.insert.sync({"a.md": "ann KNOWS bob\nann READS news", "b.md": "bob LIKES tea"}))
    assert statuses(edited) == {"a.md": "updated", "b.md": "unchanged"}
    assert counter.calls == 3
    diff = edited.sources[0].source_diff
    assert (diff.kept, diff.retired, len(diff.added)) == ([knows], [works], 1)
    assert [w.code for w in edited.warnings] == ["fact_retired_by_source"]
    assert edited.warnings[0].source_id == "a.md"
    assert edited.warnings[0].message == (
        "1 relation was retired: source a.md no longer states them; its source_diff.retired lists them"
    )
    retired = run(g.relations.versions(works))[0]
    assert (retired.is_current, retired.invalidated_by) == (False, edited.sources[0].source_version)


def test_a_missing_source_is_retired_only_with_remove_missing():
    g = fresh_graph("sync-remove", extractor=CountingExtractor())
    first = run(g.insert.sync({"a.md": "ann KNOWS bob", "b.md": "bob LIKES tea\nann KNOWS bob"}))
    likes = first.sources[1].result.relations[0].id
    knows = first.sources[0].result.relations[0].id
    kept = run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    assert statuses(kept) == {"a.md": "unchanged"}
    assert run(g.relations.get(likes)).is_current
    removed = run(g.insert.sync({"a.md": "ann KNOWS bob"}, remove_missing=True))
    assert statuses(removed) == {"a.md": "unchanged", "b.md": "removed"}
    entry = removed.sources[1]
    assert (entry.source_version, entry.result, entry.source_diff.model_dump()) == (
        None,
        None,
        {"kept": [], "added": [], "retired": [likes]},
    )
    assert [(w.code, w.source_id) for w in removed.warnings] == [("fact_retired_by_source", "b.md")]
    retired = run(g.relations.versions(likes))[0]
    assert (retired.is_current, retired.invalidated_by) == (False, first.sources[1].source_version)
    assert run(g.relations.get(knows)).is_current
    assert "bob -[LIKES]-> tea" not in run(g.retrieve("bob tea")).context
    assert "bob -[LIKES]-> tea" in run(g.retrieve("bob tea", as_of=first.sources[1].result.created_at)).context
    again = run(g.insert.sync({"a.md": "ann KNOWS bob"}, remove_missing=True))
    assert statuses(again) == {"a.md": "unchanged"}
    back = run(g.insert.sync({"a.md": "ann KNOWS bob", "b.md": "bob LIKES tea"}))
    assert statuses(back) == {"a.md": "unchanged", "b.md": "added"}
    assert back.sources[1].source_diff.added == [likes]
    assert run(g.relations.get(likes)).is_current


def test_entities_of_a_removed_source_no_longer_seed_search_or_retrieve():
    g = fresh_graph("sync-orphan", extractor=CountingExtractor())
    first = run(g.insert.sync({"a.md": "ann KNOWS bob", "b.md": "cat LIKES tea\nbob READS tea"}))
    run(g.entities.create("kettle", "Thing"))
    removed = run(g.insert.sync({"a.md": "ann KNOWS bob"}, remove_missing=True))
    assert statuses(removed) == {"a.md": "unchanged", "b.md": "removed"}
    hits = run(g.search("cat bob tea kettle", kinds=["entity"])).hits
    assert sorted(h.id for h in hits) == ["thing:bob", "thing:kettle"]
    assert [s.id for s in run(g.retrieve("cat tea")).seeds] == []
    then = first.sources[1].result.created_at
    assert {s.id for s in run(g.retrieve("cat tea", as_of=then)).seeds} == {"thing:cat", "thing:tea"}
    run(g.insert.sync({"a.md": "ann KNOWS bob", "b.md": "cat LIKES tea"}))
    assert {s.id for s in run(g.retrieve("cat tea")).seeds} == {"thing:cat", "thing:tea"}


def test_a_removed_or_replaced_source_stops_counting_toward_source_counts():
    g = fresh_graph("sync-count", extractor=CountingExtractor())
    first = run(g.insert.sync({"a.md": "ann KNOWS bob", "b.md": "ann KNOWS bob"}))
    rid = first.sources[0].result.relations[0].id

    def counts(**at):
        found = run(g.retrieve("ann", **at)).subgraph
        return [r.source_count for r in found.relations], {e.id: e.source_count for e in found.entities}

    def current():
        return run(g.relations.get(rid)).source_count, run(g.entities.get("thing:ann")).source_count

    then = first.sources[1].result.created_at
    run(g.insert.sync({"a.md": ""}))
    assert current() == (1, 1)
    assert run(g.readiness()).counts["sources"] == 1
    assert [e.source_id for e in run(g.relations.evidence(rid)).items] == ["b.md", "a.md"]
    assert counts(known_at=then) == ([2], {"thing:ann": 2, "thing:bob": 2})
    assert counts() == ([1], {"thing:ann": 1, "thing:bob": 1})
    run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    assert current() == (2, 2)
    assert run(g.readiness()).counts["sources"] == 2
    run(g.insert.sync({"a.md": "ann KNOWS bob", "b.md": "ann LIKES tea"}))
    assert current() == (1, 2)
    run(g.insert.sync({"a.md": "ann KNOWS bob", "b.md": "ann LIKES tea", "c.md": "ann KNOWS bob"}))
    assert current() == (2, 3)


def test_a_source_removed_from_a_widely_stated_fact_stops_counting_before_the_next_insert_adds_to_it():
    g = fresh_graph("sync-count-hub", extractor=CountingExtractor())
    files = {f"{i}.md": "ann KNOWS bob" for i in range(17)}
    rid = run(g.insert.sync(files)).sources[0].result.relations[0].id

    def current():
        return run(g.relations.get(rid)).source_count, run(g.entities.get("thing:ann")).source_count

    assert current() == (17, 17)
    run(g.insert.sync({"0.md": ""}))
    assert current() == (16, 16)
    run(g.insert.sync({"new.md": "ann KNOWS bob"}))
    assert current() == (17, 17)
    witness = run(g.store.match_nodes(g.namespace, "SourceCountWitness", equals={"target_id": "thing:ann"}))
    assert [w["count"] for w in witness] == [17]
    run(g.insert.sync({"0.md": "ann KNOWS bob"}))
    assert current() == (18, 18)


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store keeps the version marks of a stopped restore")
def test_a_restore_stopped_after_its_version_marks_leaves_the_next_insert_counting_exactly(monkeypatch):
    g = fresh_graph("sync-count-restore", extractor=CountingExtractor())
    files = {f"{i}.md": "ann KNOWS bob" for i in range(17)}
    run(g.insert.sync({**files, "a.md": "ann KNOWS bob"}))
    run(g.insert.sync({"a.md": ""}))
    run(g.insert.sync({"new.md": "ann KNOWS bob"}))
    assert run(g.entities.get("thing:ann")).source_count == 18
    real = g.store.upsert_nodes

    async def stop(ns, label, rows, *args, **kwargs):
        """Stop the restore right after it writes its version marks, as a dropped connection does, once.

        @param ns (str): the namespace.
        @param label (str): the node label.
        @param rows (list[tuple[str, dict]]): the nodes to write.
        @param args (Any): the call's other arguments.
        @param kwargs (Any): the call's options.
        @return (Any): what the store returns, unless the write restores a version, which raises.
        """
        result = await real(ns, label, rows, *args, **kwargs)
        if label == "SourceVersion" and any(props.get("replaced_by", "") is None for _, props in rows):
            monkeypatch.setattr(g.store, "upsert_nodes", real)
            raise RuntimeError("connection lost")
        return result

    monkeypatch.setattr(g.store, "upsert_nodes", stop)
    try:
        run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    except RuntimeError:
        pass
    monkeypatch.setattr(g.store, "upsert_nodes", real)
    run(g.insert.sync({"other.md": "ann KNOWS bob"}))
    assert run(g.entities.get("thing:ann")).source_count == 20
    witness = run(g.store.match_nodes(g.namespace, "SourceCountWitness", equals={"target_id": "thing:ann"}))
    assert [w["count"] for w in witness] == [20]


def test_an_as_of_read_before_a_removal_still_quotes_the_removed_source():
    g = fresh_graph("sync-count-as-of", extractor=CountingExtractor())
    first = run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    then = first.sources[0].result.created_at
    run(g.insert.sync({"a.md": ""}))
    assert run(g.entities.get("thing:ann")).source_count == 0

    def quoted(**at):
        return "SOURCE | ann KNOWS bob" in run(g.retrieve(entity_ids=["thing:ann"], **at)).context

    assert (quoted(as_of=then), quoted(known_at=then), quoted()) == (True, True, False)


def test_a_source_restated_without_a_fact_keeps_its_count_until_it_is_replaced():
    counter = CountingExtractor()
    g = fresh_graph("sync-count-restated", extractor=counter)
    first = run(g.insert.sync({"a.md": "ann KNOWS bob", "b.md": "ann KNOWS bob"}))
    rid = first.sources[0].result.relations[0].id
    extract = counter.extract
    counter.extract = _yields_likes(extract)
    run(g.insert.sync({"a.md": "ann KNOWS bob"}, force=True))
    assert run(g.relations.get(rid)).source_count == 2
    counter.extract = extract
    run(g.insert.sync({"c.md": "ann KNOWS bob"}))
    assert run(g.relations.get(rid)).source_count == 3
    run(g.insert.sync({"b.md": ""}))
    assert run(g.relations.get(rid)).source_count == 2


async def crash(*args, **kwargs):
    raise RuntimeError("crash mid-write")


def test_a_sync_that_failed_mid_write_is_written_again(monkeypatch):
    g = fresh_graph("sync-crash", extractor=CountingExtractor())
    monkeypatch.setattr(_ops, "upsert_relations", crash)
    assert statuses(run(g.insert.sync({"a.md": "ann KNOWS bob"}))) == {"a.md": "failed"}
    monkeypatch.undo()
    retry = run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    assert statuses(retry) == {"a.md": "added"}
    assert [r.type for r in run(g.relations.list()).items] == ["KNOWS"]


def test_a_failed_sync_back_to_an_older_text_is_written_again(monkeypatch):
    g = fresh_graph("sync-crash-back", extractor=CountingExtractor())
    first = run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    run(g.insert.sync({"a.md": "ann LIKES tea"}))
    monkeypatch.setattr(_ops, "upsert_preferences", crash)
    assert statuses(run(g.insert.sync({"a.md": "ann KNOWS bob"}))) == {"a.md": "failed"}
    monkeypatch.undo()
    retry = run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    assert statuses(retry) == {"a.md": "updated"}
    assert retry.sources[0].source_version == first.sources[0].source_version
    assert [r.type for r in run(g.relations.list()).items] == ["KNOWS"]


def test_a_later_sync_replaces_the_version_a_failed_sync_left(monkeypatch):
    g = fresh_graph("sync-crash-orphan", extractor=CountingExtractor())
    run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    monkeypatch.setattr(_ops, "upsert_relations", crash)
    assert statuses(run(g.insert.sync({"a.md": "zed KNOWS quux"}))) == {"a.md": "failed"}
    monkeypatch.undo()
    run(g.insert.sync({"a.md": "ann LIKES tea"}))
    assert run(g.search("quux", kinds=["passage"])).hits == []
    assert [r.text for r in run(g.retrieve("zed quux")).context_records if r.kind == "passage"] == []


def test_removing_a_source_whose_only_sync_failed_retires_its_version(monkeypatch):
    g = fresh_graph("sync-crash-remove", extractor=CountingExtractor())
    monkeypatch.setattr(_ops, "upsert_relations", crash)
    assert statuses(run(g.insert.sync({"a.md": "zed KNOWS quux"}))) == {"a.md": "failed"}
    monkeypatch.undo()
    left = {"a.md": "removed"} if AUTO_COMMIT else {}
    assert statuses(run(g.insert.sync({"a.md": ""}, dry_run=True))) == left
    assert statuses(run(g.insert.sync({}, remove_missing=True, dry_run=True))) == left
    assert statuses(run(g.insert.sync({}, remove_missing=True))) == left
    assert run(g.search("quux", kinds=["passage"])).hits == []


def test_entities_find_leaves_out_the_entities_of_a_removed_source():
    g = fresh_graph("sync-find", extractor=CountingExtractor())
    run(g.insert.sync({"a.md": "ann KNOWS bob", "b.md": "cat LIKES tea\nbob READS tea"}))
    run(g.entities.create("cat", "Zoo"))
    run(g.insert.sync({"a.md": "ann KNOWS bob"}, remove_missing=True))

    def found(name, **options):
        return [m.entity.id for m in run(g.entities.find(name, **options))]

    assert (found("cat"), found("cat", limit=1), found("tea", fuzzy=True)) == (["zoo:cat"], ["zoo:cat"], [])
    assert found("bob") == ["thing:bob"]
    run(g.insert.sync({"a.md": "ann KNOWS bob", "b.md": "cat LIKES tea"}))
    assert found("cat") == ["thing:cat", "zoo:cat"]


def test_a_none_text_leaves_its_source_as_it_is():
    counter = CountingExtractor()
    g = fresh_graph("sync-none", extractor=counter)
    run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    result = run(g.insert.sync({"a.md": None, "b.md": "bob LIKES tea"}, remove_missing=True))
    assert statuses(result) == {"b.md": "added"}
    assert counter.calls == 2


def test_a_source_with_a_failed_chunk_is_extracted_again_on_the_next_sync():
    from selfgraph.extraction.extractor import _EntitiesOut, _EntityOut

    failing = [True]

    def entities(system, user):
        if failing[0] and "Bob" in user:
            raise RuntimeError("provider 500")
        return _EntitiesOut(entities=[_EntityOut(type="Person", name=n) for n in ("Ann", "Bob") if n in user])

    g = fresh_graph("sync-partial", llm=FakeLLM({"_EntitiesOut": entities}))
    sources = {"notes.md": "Ann likes tea. " * 400 + "\n\n" + "Bob likes coffee. " * 400}
    first = run(g.insert.sync(sources))
    assert statuses(first) == {"notes.md": "added"}
    assert "extraction_partial_failure" in [w.code for w in first.warnings]
    assert [e.name for e in run(g.entities.list()).items] == ["Ann"]
    assert statuses(run(g.insert.sync(sources))) == {"notes.md": "updated"}
    failing[0] = False
    retried = run(g.insert.sync(sources))
    assert statuses(retried) == {"notes.md": "updated"}
    assert retried.warnings == []
    assert sorted(e.name for e in run(g.entities.list()).items) == ["Ann", "Bob"]
    assert statuses(run(g.insert.sync(sources))) == {"notes.md": "unchanged"}


class FailingExtractor(CountingExtractor):
    async def extract(self, document):
        """Fail on a text that says BOOM, and read the others as CountingExtractor does.

        @param document (ParsedDocument): the text.
        @return (Extraction): the entities and relations.
        """
        if "BOOM" in document.text:
            raise RuntimeError("provider 500")
        return await super().extract(document)


def test_a_failing_source_is_reported_and_the_rest_still_sync():
    g = fresh_graph("sync-fail", extractor=FailingExtractor())
    old = run(g.insert.sync({"old.md": "olga KNOWS oleg"})).sources[0].result.relations[0].id
    result = run(g.insert.sync({"a.md": "ann KNOWS bob", "b.md": "BOOM", "c.md": "cid LIKES tea"}, remove_missing=True))
    assert statuses(result) == {"a.md": "added", "b.md": "failed", "c.md": "added"}
    failed = result.sources[1]
    assert (failed.source_version, failed.source_diff, failed.result) == (None, None, None)
    assert [(w.code, w.source_id, w.message) for w in result.warnings] == [
        ("source_failed", "b.md", "b.md failed: ExtractionError: extraction failed: provider 500")
    ]
    assert run(g.relations.get(old)).is_current
    again = run(g.insert.sync({"a.md": "ann KNOWS bob", "c.md": "cid LIKES tea"}, remove_missing=True))
    assert statuses(again) == {"a.md": "unchanged", "c.md": "unchanged", "old.md": "removed"}


def test_an_llm_error_every_source_would_hit_stops_the_sync():
    llm = FakeLLM({"_EntitiesOut": ExtractionError("no API key for LLM provider openai", code="llm_auth_failed")})
    g = fresh_graph("sync-keyless", llm=llm)
    with pytest.raises(ExtractionError) as caught:
        run(g.insert.sync({"a.md": "Ann met Bob.", "b.md": "Cid met Dee.", "c.md": "Eve met Fay."}))
    assert caught.value.code == "llm_auth_failed"
    assert llm.calls and all("Ann met Bob." in user for _, _, user in llm.calls)


def test_a_changed_extraction_extracts_an_unchanged_text_again():
    g = fresh_graph("sync-reextract", extraction="regex")
    sources = {"a.md": "Ann Lee works at Acme Corp."}
    run(g.insert.sync(sources))
    llm = extracting_llm([("Person", "Ann Lee"), ("Company", "Acme Corp")], [("Ann Lee", "WORKS_AT", "Acme Corp")])
    upgraded = new_graph(store=g.store, namespace=g.namespace, llm=llm)
    first = run(upgraded.insert.sync(sources))
    assert statuses(first) == {"a.md": "updated"}
    calls = len(llm.calls)
    assert calls > 0
    relations = run(upgraded.relations.list()).items
    assert [(r.from_entity, r.type, r.to_entity) for r in relations] == [("person:ann-lee", "WORKS_AT", "company:acme")]
    assert statuses(run(upgraded.insert.sync(sources))) == {"a.md": "unchanged"} and len(llm.calls) == calls
    guided = run(upgraded.insert.sync(sources, instructions={"entities": "Only people."}))
    assert statuses(guided) == {"a.md": "updated"} and len(llm.calls) == 2 * calls


class DownExtractor:
    async def extract(self, document):
        """Fail like a provider that is down.

        @param document (ParsedDocument): the text.
        @return (Extraction): never returns.
        """
        raise RuntimeError("provider down")


def test_hosts_with_different_extraction_settings_warn_once_per_sync():
    g = fresh_graph("sync-settings-changed", extraction="regex")
    sources = {"a.md": "ann KNOWS bob", "b.md": "cid LIKES tea"}
    run(g.insert.sync(sources))
    down = new_graph(store=g.store, namespace=g.namespace, extractor=DownExtractor())
    failed = run(down.insert.sync(sources))
    assert statuses(failed) == {"a.md": "failed", "b.md": "failed"}
    assert not [w for w in failed.warnings if w.code == "extraction_settings_changed"]
    custom = new_graph(store=g.store, namespace=g.namespace, extractor=CountingExtractor())
    first = run(custom.insert.sync({**sources, "c.md": "dan KNOWS eve"}))
    assert statuses(first) == {"a.md": "updated", "b.md": "updated", "c.md": "added"}
    assert [(w.code, w.source_id, w.message) for w in first.warnings if w.code == "extraction_settings_changed"] == [
        (
            "extraction_settings_changed",
            None,
            "extracted 2 source(s) with unchanged text again because they were last extracted with tier 'regex' "
            "and this sync runs tier 'custom'; hosts that sync one graph with different extraction settings extract "
            "it all again on every sync",
        )
    ]
    assert not [w for w in run(custom.insert.sync(sources)).warnings if w.code == "extraction_settings_changed"]
    assert not [w for w in run(g.insert.sync(sources, force=True)).warnings if w.code == "extraction_settings_changed"]
    upgraded = new_graph(store=g.store, namespace=g.namespace, llm=extracting_llm([("Person", "Ann")], []))
    run(upgraded.insert.sync({"a.md": "ann KNOWS bob"}))
    back = run(custom.insert.sync(sources))
    assert [w.message for w in back.warnings if w.code == "extraction_settings_changed"] == [
        "extracted 2 source(s) with unchanged text again because they were last extracted with tier 'regex' or other "
        "chunking, spaCy model, or LLM settings and this sync runs tier 'custom'; hosts that sync one graph with different "
        "extraction settings extract it all again on every sync"
    ]


def test_force_extracts_again_and_retires_what_the_text_no_longer_yields():
    counter = CountingExtractor()
    g = fresh_graph("sync-force", extractor=counter)
    first = run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    knows = first.sources[0].result.relations[0].id
    assert statuses(run(g.insert.sync({"a.md": "ann KNOWS bob"}))) == {"a.md": "unchanged"}
    counter.extract = _yields_likes(counter.extract)
    forced = run(g.insert.sync({"a.md": "ann KNOWS bob"}, force=True))
    assert statuses(forced) == {"a.md": "updated"} and counter.calls == 2
    assert forced.sources[0].source_diff.retired == [knows]
    assert run(g.relations.get(knows)) is None
    with pytest.raises(ValidationError, match="^force must be a boolean"):
        run(g.insert.sync({"a.md": "ann KNOWS bob"}, force="yes"))


def test_a_re_extraction_that_failed_mid_write_is_extracted_again(monkeypatch):
    g = fresh_graph("sync-crash-reextract", extraction="regex")
    run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    custom = new_graph(store=g.store, namespace=g.namespace, extractor=CountingExtractor())
    monkeypatch.setattr(_ops, "upsert_relations", crash)
    assert statuses(run(custom.insert.sync({"a.md": "ann KNOWS bob"}))) == {"a.md": "failed"}
    monkeypatch.undo()
    assert statuses(run(custom.insert.sync({"a.md": "ann KNOWS bob"}))) == {"a.md": "updated"}


def test_a_retry_of_a_failed_chunk_that_failed_mid_write_is_extracted_again(monkeypatch):
    from selfgraph.extraction.extractor import _EntitiesOut, _EntityOut

    failing = [True]

    def entities(system, user):
        if failing[0] and "Bob" in user:
            raise RuntimeError("provider 500")
        return _EntitiesOut(entities=[_EntityOut(type="Person", name=n) for n in ("Ann", "Bob") if n in user])

    g = fresh_graph("sync-partial-crash", llm=FakeLLM({"_EntitiesOut": entities}))
    sources = {"notes.md": "Ann likes tea. " * 400 + "\n\n" + "Bob likes coffee. " * 400}
    assert "extraction_partial_failure" in [w.code for w in run(g.insert.sync(sources)).warnings]
    failing[0] = False
    monkeypatch.setattr(_ops, "upsert_relations", crash)
    assert statuses(run(g.insert.sync(sources))) == {"notes.md": "failed"}
    monkeypatch.undo()
    assert sorted(e.name for e in run(g.entities.list()).items) == (["Ann", "Bob"] if AUTO_COMMIT else ["Ann"])
    retried = run(g.insert.sync(sources))
    assert statuses(retried) == {"notes.md": "updated"}
    assert retried.warnings == []
    assert sorted(e.name for e in run(g.entities.list()).items) == ["Ann", "Bob"]
    assert statuses(run(g.insert.sync(sources))) == {"notes.md": "unchanged"}


def _yields_likes(extract):
    async def run_it(document):
        """Extract as before, from the text with KNOWS read as LIKES.

        @param document (ParsedDocument): the text.
        @return (Extraction): the entities and relations.
        """
        return await extract(document.model_copy(update={"text": document.text.replace("KNOWS", "LIKES")}))

    return run_it


@pytest.mark.parametrize(
    ("sources", "message"),
    [
        (["a.md"], "^sources must be a mapping of source id to text, got array$"),
        ({1: "x"}, "^source_id must be a string, got number$"),
        ({" ": "x"}, "^source_id cannot be empty$"),
        ({"a.md": "a\x00b"}, r"^sources\['a.md'\] must be text without NUL characters$"),
        ({"a.md": 3}, r"^sources\['a.md'\] must be text without NUL characters$"),
        ({}, "^folder cannot be empty$"),
    ],
)
def test_sync_rejects_bad_sources_before_any_write(sources, message):
    counter = CountingExtractor()
    g = fresh_graph("sync-bad", extractor=counter)
    folder = " " if sources == {} else None
    with pytest.raises(ValidationError, match=message):
        run(
            g.insert.sync({"z.md": "ann KNOWS bob", **sources} if isinstance(sources, dict) else sources, folder=folder)
        )
    assert counter.calls == 0


def test_an_empty_text_retires_its_source():
    g = fresh_graph("sync-empty", extractor=CountingExtractor())
    first = run(g.insert.sync({"a.md": "ann KNOWS bob", "b.md": "bob LIKES tea"}))
    knows, likes = (s.result.relations[0].id for s in first.sources)
    emptied = run(g.insert.sync({"a.md": " \n", "b.md": "bob LIKES tea", "c.md": ""}))
    assert statuses(emptied) == {"a.md": "removed", "b.md": "unchanged"}
    assert [(w.code, w.message) for w in emptied.warnings] == [
        (
            "fact_retired_by_source",
            "1 relation was retired: source a.md was removed; its source_diff.retired lists them",
        ),
        ("source_skipped", "c.md was skipped: it is empty"),
    ]
    assert emptied.sources[0].source_diff.retired == [knows]
    assert run(g.relations.get(knows)) is None
    assert run(g.relations.get(likes)).is_current
    assert statuses(run(g.insert.sync({"a.md": ""}))) == {}


def test_a_dry_run_reports_each_status_and_writes_nothing():
    counter = CountingExtractor()
    g = fresh_graph("sync-dry-run", extractor=counter)
    run(g.insert.sync({"a.md": "ann KNOWS bob", "b.md": "bob LIKES tea", "c.md": "cy LIKES tea"}))
    sources = {"a.md": "ann KNOWS bob", "b.md": "bob LIKES cake", "d.md": "dan KNOWS eve"}
    plan = run(g.insert.sync(sources, remove_missing=True, dry_run=True))
    assert statuses(plan) == {"a.md": "unchanged", "b.md": "updated", "c.md": "removed", "d.md": "added"}
    assert (counter.calls, plan.warnings) == (3, [])
    assert all(s.result is None and s.source_diff is None for s in plan.sources)
    assert statuses(run(g.insert.sync(sources, remove_missing=True))) == statuses(plan)


@pytest.mark.parametrize("dry_run", [True, False])
def test_the_store_calls_of_remove_missing_do_not_grow_with_the_sources_retired_before(monkeypatch, dry_run):
    g = fresh_graph("sync-retired-reads", extractor=CountingExtractor())
    calls = []

    def counting(name):
        real = getattr(g.store, name)

        def call(*args, **kwargs):
            calls.append(name)
            return real(*args, **kwargs)

        return call

    def cost():
        calls.clear()
        assert run(g.insert.sync({}, remove_missing=True, dry_run=dry_run)).sources == []
        return len(calls)

    run(g.insert.sync({"0.md": "n0 KNOWS bob"}))
    run(g.insert.sync({}, remove_missing=True))
    for name in ("match_nodes", "child_nodes", "get_node", "transaction"):
        monkeypatch.setattr(g.store, name, counting(name))
    few = cost()
    run(g.insert.sync({f"{n}.md": f"n{n} KNOWS bob" for n in range(1, 9)}))
    run(g.insert.sync({}, remove_missing=True))
    assert cost() == few


def test_remove_missing_retires_only_the_sources_of_the_same_folder():
    g = fresh_graph("sync-folders", extractor=CountingExtractor())
    manual = run(g.insert.text("eve KNOWS fay", source_id="elsewhere/manual.txt")).relations[0].id
    run(g.insert.sync({"a.md": "ann KNOWS bob"}, folder="/notes"))
    other = run(g.insert.sync({"b.md": "bob LIKES tea"}, folder="/other")).sources[0].result.relations[0].id
    plain = run(g.insert.sync({"c.md": "cy LIKES tea"})).sources[0].result.relations[0].id
    removed = run(g.insert.sync({}, folder="/notes", remove_missing=True))
    assert statuses(removed) == {"a.md": "removed"}
    assert all(run(g.relations.get(rid)).is_current for rid in (manual, other, plain))
    assert statuses(run(g.insert.sync({}, remove_missing=True))) == {"c.md": "removed"}
    moved = run(g.insert.sync({"b.md": "bob LIKES tea"}, folder="/notes"))
    assert statuses(moved) == {"b.md": "unchanged"}
    assert statuses(run(g.insert.sync({}, folder="/other", remove_missing=True))) == {}
    assert statuses(run(g.insert.sync({}, folder="/notes", remove_missing=True))) == {"b.md": "removed"}
    assert run(g.relations.get(manual)).is_current


def count_transactions(g, monkeypatch):
    """Count the transactions a graph opens from now on.

    @param g (SelfGraph): the graph.
    @param monkeypatch (pytest.MonkeyPatch): the patcher that restores the store.
    @return (list[int]): one entry per transaction.
    """
    opened, begin = [], g.store.transaction

    def transaction():
        opened.append(1)
        return begin()

    monkeypatch.setattr(g.store, "transaction", transaction)
    return opened


def test_a_sync_opens_a_transaction_only_for_the_sources_whose_folder_or_path_changed(monkeypatch):
    g = fresh_graph("sync-idle", extractor=CountingExtractor())
    sources = {"a.md": "ann KNOWS bob", "b.md": "bob LIKES tea"}
    run(g.insert.sync(sources, folder="/notes", path="/x"))
    opened = count_transactions(g, monkeypatch)

    def sync(given, **where):
        opened.clear()
        assert set(statuses(run(g.insert.sync(given, **where))).values()) == {"unchanged"}
        return len(opened), run(_ops.synced_sources(g.store, g.namespace, where["folder"]))

    assert sync(sources, folder="/notes", path="/x") == (0, {"a.md": "/x", "b.md": "/x"})
    assert sync(sources, folder="/notes") == (0, {"a.md": "/x", "b.md": "/x"})
    assert sync({"a.md": sources["a.md"]}, folder="/notes", path="/y") == (1, {"a.md": "/y", "b.md": "/x"})
    assert sync(sources, folder="/notes", path="/y") == (1, {"a.md": "/y", "b.md": "/y"})
    assert sync({"b.md": sources["b.md"]}, folder="/other") == (1, {"b.md": "/y"})
    assert sync(sources, folder="/other", path="/y") == (1, {"a.md": "/y", "b.md": "/y"})


def test_a_sync_that_changes_nothing_still_stores_a_new_schema_once(monkeypatch):
    sources = {"a.md": "ann KNOWS bob", "b.md": "bob LIKES tea"}
    g = fresh_graph("sync-schema", extractor=CountingExtractor())
    run(g.insert.sync(sources))
    schema = {"entities": [{"name": "Thing"}], "relations": [{"type": "KNOWS"}]}
    typed = new_graph(namespace=g.namespace, extractor=CountingExtractor(), schema=schema)
    opened = count_transactions(typed, monkeypatch)
    assert statuses(run(typed.insert.sync(sources))) == {"a.md": "unchanged", "b.md": "unchanged"}
    assert len(opened) == 1
    assert new_graph(namespace=g.namespace).schema == typed.schema
    run(typed.insert.sync(sources))
    assert len(opened) == 1


LONG_NAME = "University of Texas MD Anderson Cancer Center"


@pytest.mark.parametrize(
    ("entities", "target", "message"),
    [
        (
            [("Person", "Ann"), ("Company", "Acme"), ("Organization", "Acme")],
            "Acme",
            "unresolved extracted entity reference 'Acme': multiple entity types match",
        ),
        (
            [("Person", "Ann"), ("Organization", LONG_NAME)],
            LONG_NAME,
            f"dropped an extracted entity: name {LONG_NAME!r} has more than 6 words",
        ),
    ],
)
def test_a_dropped_extracted_relation_keeps_the_source_facts_and_is_extracted_again(entities, target, message):
    llm = extracting_llm([("Person", "Ann"), ("Company", "Acme")], [("Ann", "WORKS_AT", "Acme")])
    g = fresh_graph("sync-dropped", llm=llm)
    first = run(g.insert.sync({"notes.md": "Ann works at Acme."}))
    works = first.sources[0].result.relations[0].id
    llm.responses = extracting_llm(entities, [("Ann", "WORKS_AT", target)]).responses
    sources = {"notes.md": "Ann works at Acme. More about where Ann works."}
    edited = run(g.insert.sync(sources))
    assert [(w.code, w.message) for w in edited.warnings] == [("extraction_partial_failure", message)]
    assert edited.warnings[0].chunk_id is not None
    assert edited.sources[0].source_diff.retired == []
    assert [r.id for r in run(g.relations.list()).items] == [works]
    assert statuses(run(g.insert.sync(sources))) == {"notes.md": "updated"}


@pytest.mark.parametrize("entities", [[("Organization", LONG_NAME)], [("Company", "Acme"), ("Organization", "Acme")]])
def test_a_dropped_extracted_relation_keeps_only_the_facts_of_its_entities(entities):
    people = [("Person", "Ann"), ("Person", "Bob"), ("Person", "Cy")]
    llm = extracting_llm([*people, ("Company", "Acme")], [("Ann", "WORKS_AT", "Acme"), ("Bob", "KNOWS", "Cy")])
    g = fresh_graph("sync-dropped-scope", llm=llm)
    first = run(g.insert.sync({"notes.md": "Ann works at Acme. Bob knows Cy."}))
    works = next(r.id for r in first.sources[0].result.relations if r.type == "WORKS_AT")
    target = entities[0][1]
    llm.responses = extracting_llm([*people[:1], *entities], [("Ann", "WORKS_AT", target)]).responses
    for _ in range(2):
        edited = run(g.insert.sync({"notes.md": f"Ann works at {target}."}))
        assert edited.sources[0].status == "updated"
        assert [r.id for r in run(g.relations.list()).items] == [works]
    llm.responses = extracting_llm(people[:1]).responses
    gone = run(g.insert.sync({"notes.md": "Ann."}))
    assert gone.sources[0].source_diff.retired == [works]
    assert run(g.relations.list()).items == []


def test_a_dropped_extracted_relation_matches_a_spelling_variant_of_a_stored_entity():
    llm = extracting_llm(
        [("Person", "Dr. Lee"), ("Organization", "MD Anderson"), ("Person", "Bob"), ("Person", "Cy")],
        [("Dr. Lee", "WORKS_AT", "MD Anderson"), ("Bob", "KNOWS", "Cy")],
    )
    g = fresh_graph("sync-dropped-variant", llm=llm)
    first = run(g.insert.sync({"notes.md": "Dr. Lee works at MD Anderson. Bob knows Cy."}))
    works = next(r.id for r in first.sources[0].result.relations if r.type == "WORKS_AT")
    llm.responses = extracting_llm([("Organization", LONG_NAME)], [("Dr Lee", "WORKS_AT", LONG_NAME)]).responses
    edited = run(g.insert.sync({"notes.md": f"Dr Lee works at {LONG_NAME}."}))
    assert edited.sources[0].status == "updated"
    assert [r.id for r in run(g.relations.list()).items] == [works]


def test_a_dropped_extracted_decision_keeps_the_facts_of_its_steps():
    from selfgraph.extraction.extractor import _DecisionsOut, _DecOut, _StepOut

    people = [("Person", "Ann"), ("Service", "Billing"), ("Technology", "Postgres")]
    llm = extracting_llm([*people, ("Person", "Bob"), ("Person", "Cy")], [("Bob", "KNOWS", "Cy")])

    def decide(rationale):
        step = _StepOut(from_name="Billing", type="USES", to_name="Postgres")
        dec = _DecOut(title="Move billing", actor_name="Ann", rationale=rationale, steps=[step])
        return _DecisionsOut(decisions=[dec])

    llm.responses["_DecisionsOut"] = decide("Cheaper.")
    g = fresh_graph("sync-dropped-decision", llm=llm)
    first = run(g.insert.sync({"notes.md": "Ann moved Billing to Postgres. Cheaper. Bob knows Cy."}))
    uses = next(r.id for r in first.sources[0].result.relations if r.type == "USES")
    llm.responses = {**extracting_llm(people).responses, "_DecisionsOut": decide("Cheaper.\x1bFaster.")}
    edited = run(g.insert.sync({"notes.md": "Ann moved Billing to Postgres. Cheaper. Faster."}))
    assert edited.sources[0].status == "updated"
    assert [r.id for r in run(g.relations.list()).items] == [uses]


@pytest.mark.parametrize("outcome", ["Postgres", "Kafka", None])
def test_a_decision_with_a_dropped_actor_is_dropped_and_the_stored_one_stays_while_stated(outcome):
    from selfgraph.extraction.extractor import _DecisionsOut, _DecOut

    entities = [("Person", "Ann"), ("Technology", "Postgres"), ("Technology", "Kafka")]

    def decide(actor, outcome):
        dec = _DecOut(title="Use a queue", actor_name=actor, outcome_name=outcome, status="active")
        return {**extracting_llm(entities).responses, "_DecisionsOut": _DecisionsOut(decisions=[dec])}

    llm = extracting_llm([])
    llm.responses = decide("Ann", "Postgres")
    g = fresh_graph("sync-dropped-actor", llm=llm)
    [stored] = run(g.insert.sync({"notes.md": "Ann chose Postgres."})).sources[0].result.decisions
    actor = "the platform and infrastructure reliability team lead"
    llm.responses = decide(actor, outcome)
    edited = run(g.insert.sync({"notes.md": "Ann chose Postgres, says the lead."}))
    assert [(w.code, w.message) for w in edited.warnings] == [
        ("extraction_partial_failure", f"dropped an extracted entity: name {actor!r} has more than 6 words")
    ]
    [kept] = run(g.decisions.list()).items
    assert (kept.id, kept.actor_entity, kept.status) == (stored.id, "person:ann", "active")
    named = [("Project", "Use a queue"), ("Person", actor)]
    llm.responses = extracting_llm(named, [(actor, "OWNS", "Use a queue")]).responses
    run(g.insert.sync({"notes.md": "The lead owns the project."}))
    [gone] = run(g.decisions.list()).items
    assert (gone.id, gone.status) == (stored.id, "reversed")


def test_sync_stores_each_sources_event_time_and_metadata():
    counter = CountingExtractor()
    g = fresh_graph("sync-per-source", extractor=counter)
    times, meta = {"a": "2020-01-02"}, {"a": {"author": "ann"}, "b": {"author": "bob"}}
    res = run(g.insert.sync({"a": "x R y", "b": "y R z"}, event_time=times, metadata=meta))
    version = res.sources[0].source_version
    stored = run(g.store.get_node(g.namespace, "SourceVersion", version))
    assert stored["event_time"].startswith("2020-01-02T00:00:00") and stored["metadata_json"] == '{"author": "ann"}'
    assert res.sources[0].result.relations[0].event_time.year == 2020
    assert statuses(run(g.insert.sync({"a": "x R y", "b": "y R z"}, event_time=times, metadata=meta))) == {
        "a": "unchanged",
        "b": "unchanged",
    }
    moved = run(g.insert.sync({"a": "x R y", "b": "y R z"}, event_time={"a": "2021-01-01"}, metadata=meta))
    assert statuses(moved) == {"a": "updated", "b": "unchanged"}
    ann, cy = {"a": meta["a"]}, {"a": {"author": "cy"}}
    for given, status in (
        ({"event_time": {"a": "2021-01-01"}, "metadata": ann}, "unchanged"),
        ({"event_time": {"a": "2021-01-01"}}, "unchanged"),
        ({"metadata": cy}, "updated"),
        ({"metadata": cy}, "unchanged"),
        ({}, "unchanged"),
        ({"event_time": times, "metadata": ann}, "updated"),
        ({"event_time": times, "metadata": ann}, "unchanged"),
    ):
        again = run(g.insert.sync({"a": "x R y"}, **given))
        assert (statuses(again), [w.code for w in again.warnings]) == ({"a": status}, [])
    calls = counter.calls
    for _ in range(2):
        run(g.insert.text("x R y", source_id="a", metadata={"author": "dee"}))
        assert counter.calls == calls + 1
    with pytest.raises(ValidationError, match="metadata names sources that sources does not: c") as raised:
        run(g.insert.sync({"a": "x R y"}, metadata={"c": {}}))
    assert raised.value.field == "metadata"


def test_line_endings_and_a_bom_keep_one_source_version():
    counter = CountingExtractor()
    g = fresh_graph("sync-crlf", extractor=counter)
    lf = "ann KNOWS bob\nbob WORKS_AT acme\n"
    first = run(g.insert.text(lf, source_id="a.md", replace_source=True))
    for text in (lf.replace("\n", "\r\n"), lf.replace("\n", "\r"), "\ufeff" + lf.replace("\n", "\r\n")):
        assert run(g.insert.text(text, source_id="a.md", replace_source=True)).source_version == first.source_version
    calls = counter.calls
    synced = run(g.insert.sync({"a.md": "\ufeff" + lf.replace("\n", "\r\n")}))
    assert statuses(synced) == {"a.md": "unchanged"} and counter.calls == calls
    chunks = run(g.store.child_nodes(g.namespace, "SourceVersion", first.source_version, "HAS_CHUNK", "Chunk"))
    assert [(c["text"], lf[c["start_offset"] : c["end_offset"]]) for c in chunks] == [(lf, lf)]
