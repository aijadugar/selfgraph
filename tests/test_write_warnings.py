import asyncio

from helpers import fresh_graph, run

from selfgraph import Extraction, SelfGraph
from selfgraph.runtime import to_jsonable

SCHEMA = {
    "entities": [
        {"name": "Person", "properties": [{"name": "role", "required": True}]},
        {"name": "Company"},
    ],
    "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"]}, "to": {"types": ["Company"]}}],
}


def test_single_resource_writes_return_warnings_without_storing_them():
    class Judge:
        async def generate(self, *args, **kwargs):
            raise AssertionError("a relation without rivals needs no judgment")

    graph = fresh_graph("write-warnings", schema=SCHEMA, contradiction="llm", llm=Judge())

    async def check():
        person = await graph.entities.create("Ada", "Person", properties={"role": "builder"})
        company = await graph.entities.create("Acme", "Company")
        relation, decision = await asyncio.gather(
            graph.relations.create(company.id, "WORKS_AT", person.id), graph.decisions.create("Pick")
        )
        assert [w.code for w in relation.warnings] == ["endpoint_type_violation"] * 2
        assert set(relation.warnings[0].model_dump()) == {"code", "message", "source_id", "chunk_id", "merge_id"}
        assert decision.warnings == company.warnings == person.warnings == []
        assert (await graph.relations.get(relation.id)).warnings == []
        changed = await graph.entities.update(person.id, remove_properties=["role"])
        assert changed.warnings
        assert (await graph.entities.get(person.id)).warnings == []
        assert "warnings" not in await graph.store.get_node(graph.namespace, "Entity", person.id)
        pref = await graph.preferences.create(person.id, "employer", company.id)
        assert pref.warnings == []
        assert (await graph.preferences.update(pref.id, strength=0.5)).warnings == []
        assert (await graph.decisions.update(decision.id, title="Picked")).warnings == []
        assert (await graph.relations.update(relation.id, set_properties={"x": 1})).warnings == []
        assert (await graph.decisions.delete(decision.id)).warnings == []
        assert (await graph.relations.delete(relation.id)).warnings == []
        assert (await graph.preferences.delete(pref.id)).warnings == []
        assert (await graph.entities.delete(person.id)).warnings == []

    run(check())


def test_empty_reads_explain_empty_graph_and_missing_matches():
    graph = fresh_graph("empty-reasons", level="light")
    assert run(graph.retrieve("nobody")).reason == "empty_graph"
    assert run(graph.search("nobody")).reason == "empty_graph"
    [empty] = run(graph.check_answerable("who runs Acme")).missing_information
    assert (empty.reason, empty.terms) == ("empty_graph", ["runs", "acme"])
    run(graph.entities.create("Ada", "Person"))
    assert run(graph.retrieve("unmatched")).reason == "no_seeds_matched"
    assert run(graph.search("unmatched")).reason == "no_matches"
    assert run(graph.retrieve("Ada")).reason is None
    assert run(graph.search("Ada")).reason is None


def test_an_empty_namespace_names_one_that_differs_only_by_case_or_separators():
    held = fresh_graph("Proj.A")
    run(held.entities.create("Ada", "Person"))
    empty = SelfGraph(store=held.store, namespace=held.namespace.lower().replace(".", " "))
    assert [i.model_dump() for i in run(empty.readiness()).lint] == [
        {"code": "similar_namespace", "severity": "warning", "count": 1, "sample": [held.namespace]}
    ]
    result = run(empty.retrieve("Ada"))
    assert (result.reason, to_jsonable(result)["similar"]) == ("empty_graph", [held.namespace])
    assert "similar" not in to_jsonable(run(held.retrieve("nobody")))
    assert "similar_namespace" not in [i.code for i in run(held.readiness()).lint]


def test_tiers_report_fallbacks_and_custom_extractors(monkeypatch):
    monkeypatch.setattr("selfgraph.extraction.basic._nlp", lambda: None)
    graph = fresh_graph("fallback-tiers", extraction="spacy")
    assert graph.tiers["extraction"] == "regex"
    assert graph.tiers["seeds"] == "bm25"
    assert run(graph.insert.text("Ada builds Engines.")).tiers["extraction"] == "regex"
    assert run(graph.retrieve("Ada")).tiers["seeds"] == graph.tiers["seeds"]

    class Extractor:
        tier = "claimed"

        async def extract(self, document):
            return Extraction()

    custom = fresh_graph("custom-tiers", extractor=Extractor(), extraction="regex")
    assert custom.tiers["extraction"] == "custom"
    assert run(custom.insert.text("Ada builds Engines.")).tiers["extraction"] == "custom"
