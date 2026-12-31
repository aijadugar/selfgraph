from __future__ import annotations

from contextlib import suppress

import pytest
from helpers import make_store, run, unique_ns
from test_namespace import _close_while_held, _held

from selfgraph import Extraction, SelfGraph
from selfgraph.errors import ValidationError
from selfgraph.models import InsertWarning

BASE = "Mara Lind owns the Billing Service. The Billing Service runs in Zurich and depends on Queue Seven."


def later(**options) -> SelfGraph:
    return SelfGraph(make_store(), namespace=unique_ns("facts-later"), **options)


class Counting:
    async def extract(self, document):
        words = [word for word in document.text.split() if word.isalnum()]
        ends = [{"type": "Thing", "name": words[0]}, {"type": "Thing", "name": words[-1]}]
        link = {"from_entity": f"thing:{words[0]}", "type": "LEADS_TO", "to_entity": f"thing:{words[-1]}"}
        return Extraction.model_validate({"entities": ends, "relations": [link]})


async def nodes(graph: SelfGraph, label: str) -> list[dict]:
    found: list[dict] = []
    while page := await graph.store.match_nodes(graph.namespace, label, skip=len(found), limit=500):
        found += page
    return found


async def dump(graph: SelfGraph) -> dict[str, list]:
    keep = {
        "Entity": ("id", "name", "aliases", "properties_json", "source_count"),
        "Evidence": ("target_id", "source_version", "chunk_id", "quote", "start_offset"),
        "Chunk": ("id", "text", "start_offset"),
        "SourceCountWitness": ("id", "count", "evidence"),
    }
    found = {k: sorted(str([row.get(p) for p in props]) for row in await nodes(graph, k)) for k, props in keep.items()}
    relations = [r async for r in graph.relations.iterate()]
    versions = [{**row, "created_at": None, "ns": None} for row in await nodes(graph, "SourceVersion")]
    found["SourceVersion"] = sorted(str(sorted(row.items(), key=str)) for row in versions)
    return {**found, "relations": sorted(str((r.id, r.revision, r.properties, r.source_count)) for r in relations)}


async def states(graph: SelfGraph) -> dict[str, str]:
    return {row.source_id: row.state for row in await graph.insert.waiting()}


@pytest.mark.parametrize("insert", ["text", "sync"])
def test_inserting_a_waiting_text_builds_it(insert):
    async def main():
        normal, saved = later(), later()
        await normal.insert.text(BASE, source_id="a")
        result = await saved.insert.text(BASE, source_id="a", facts="later")
        assert result.relations == [] and result.entities == []
        assert [h.passage.source_id for h in (await saved.search("Zurich")).hits] == ["a"]
        assert await states(saved) == {"a": "waiting"}
        await (saved.insert.sync({"a": BASE}) if insert == "sync" else saved.insert.text(BASE, source_id="a"))
        assert await saved.insert.waiting() == [] and await dump(saved) == await dump(normal)

    run(main())


def test_facts_an_older_version_wrote_end_the_wait():
    async def main():
        graph = later(extractor=Counting())
        await graph.insert.text(BASE, source_id="a", facts="later")
        [row] = await nodes(graph, "SourceVersion")
        await graph.store.upsert_node(graph.namespace, "SourceVersion", row["id"], {**row, "incomplete": None})
        assert await graph.insert.waiting() == []

    run(main())


def test_a_save_that_stops_part_way_leaves_no_text_without_its_mark(monkeypatch):
    async def main():
        for stop in range(1, 20):
            graph, writes = later(), []
            await graph.initialize()

            def stopping(write, writes=writes, stop=stop):
                async def run(*args, **options):
                    writes.append(write.__name__)
                    if len(writes) == stop:
                        raise RuntimeError("stopped")
                    return await write(*args, **options)

                return run

            for name in ("upsert_node", "upsert_nodes", "create_edges"):
                monkeypatch.setattr(graph.store, name, stopping(getattr(graph.store, name)))
            monkeypatch.setattr(graph.store, "hold_writes", lambda: pytest.fail("held a known source"), raising=False)
            with suppress(RuntimeError):
                await graph.insert.text(BASE, source_id="a", replace_source=True, facts="later")
            assert {row["facts_state"] for row in await nodes(graph, "SourceVersion")} <= {"waiting"}
            writes += [""] * stop
            await graph.insert.text(BASE, source_id="a", replace_source=True, facts="later")
            assert await states(graph) == {"a": "waiting"}
        await graph.insert.text(BASE, source_id="a", replace_source=True, facts={})
        assert await states(graph) == {}

    run(main())


def test_close_waits_for_the_list_of_waiting_texts():
    async def main():
        graph = later()
        await graph.insert.text(BASE, source_id="a", facts="later")
        listed = await _close_while_held(graph.insert.waiting(), *_held(graph.store, "match_nodes"), graph)
        assert [row.source_id for row in listed] == ["a"]

    run(main())


GIVEN = {"entities": [{"type": "Thing", "name": "Alpha"}, {"type": "Thing", "name": "Omega"}]}
GIVEN["relations"] = [{"from_entity": "thing:alpha", "type": "LEADS_TO", "to_entity": "thing:omega"}]


@pytest.mark.parametrize("before", ["extracted", "given", "waiting", "failed", "replaced", "erased"])
def test_a_save_brings_a_text_back_that_was_retired_replaced_or_erased(before):
    async def main():
        text = "Alpha leads to Omega"
        graph, normal = later(extractor=Counting()), later(extractor=Counting())
        facts = {"given": GIVEN, "waiting": "later", "failed": "later"}.get(before)
        await graph.insert.text(text, source_id="a", facts=facts)
        if before == "replaced":
            await graph.insert.text("Beta leads to Gamma", source_id="a", replace_source=True)
            await normal.insert.text("Beta leads to Gamma", source_id="a")
        elif before == "failed":
            [row] = await nodes(graph, "SourceVersion")
            await graph.store.upsert_node(graph.namespace, "SourceVersion", row["id"], {**row, "facts_state": "failed"})
        if before != "replaced":
            await (graph.sources.erase("a") if before == "erased" else graph.sources.retire("a"))
        await graph.insert.text(text, source_id="a", facts="later")
        assert await states(graph) == {"a": "waiting"}
        assert (await graph.sources.get("a")).retired_at is None
        assert text in [hit.passage.text for hit in (await graph.search("Alpha")).hits if hit.passage]
        await graph.insert.text(text, source_id="a")
        await normal.insert.text(text, source_id="a")
        found = [sorted((r.id, r.source_count) for r in (await g.relations.list()).items) for g in (graph, normal)]
        assert found[0] == found[1] and await states(graph) == {}

    run(main())


@pytest.mark.parametrize("facts", [GIVEN, None])
@pytest.mark.parametrize("replace", [False, True])
def test_a_text_that_has_its_facts_is_not_saved_again(facts, replace):
    async def main():
        graph, options = later(), {"source_id": "a", "replace_source": replace}
        await graph.insert.text(BASE, facts=facts, **options)
        before = await dump(graph)
        again = await graph.insert.text(BASE, facts="later", **options)
        assert [w.code for w in again.warnings] == ["source_unchanged"]
        assert await dump(graph) == before and await states(graph) == {}
        for other in ({"metadata": {"k": 1}}, {"event_time": "2024-01-01"}, {"force": True}):
            await graph.insert.text(BASE, facts="later", **options, **other)
            assert await states(graph) == {"a": "waiting"}
            await graph.insert.text(BASE, facts=facts, **options)

    run(main())


def test_a_text_without_facts_waits_whatever_its_chunking_was():
    async def main():
        graph = later()
        await graph.insert.text(BASE, source_id="empty", facts={})
        await graph.insert.text(BASE, source_id="off", extraction="off")
        await graph.insert.facts(GIVEN, source_id="apart")
        for source_id in ("empty", "off", "apart"):
            await graph.insert.text(BASE, source_id=source_id, facts="later", chunking="markdown")
        assert await states(graph) == dict.fromkeys(("empty", "off", "apart"), "waiting")

    run(main())


def test_later_refuses_options_the_build_would_lose():
    async def main():
        graph = later()
        for options in (
            {"facts": "later", "resolver": "exact"},
            {"facts": "later", "extraction": "regex"},
            {"facts": "soon"},
        ):
            with pytest.raises(ValidationError) as caught:
                await graph.insert.text("a", source_id="a", **options)
            assert caught.value.field == "facts"

    run(main())


def test_a_version_that_failed_in_part_is_finished_and_not_only_added_to():
    class Half(Counting):
        failing = True

        def pop_warnings(self):
            failed = InsertWarning(code="extraction_partial_failure", message="chunk 1 failed", chunk_id="c1")
            return [failed] if self.failing else []

    class Other:
        async def extract(self, document):
            return Extraction.model_validate({"entities": [{"type": "Thing", "name": "Alpha"}]})

    async def main():
        half = Half()
        graph = later(extractor=half)
        await graph.insert.text("Alpha leads to Omega", source_id="a")
        await graph.insert.text("Alpha leads to Omega", source_id="a", facts="later")
        assert await states(graph) == {"a": "waiting"} and len((await graph.relations.list()).items) == 1
        other = SelfGraph(graph.store, namespace=graph.namespace, extractor=Other())
        await other.insert.text("Alpha leads to Omega", source_id="a")
        assert (await graph.relations.list()).items == [] and await states(graph) == {}

    run(main())
