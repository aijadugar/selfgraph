import asyncio
import json
import re
from pathlib import Path

from helpers import fresh_graph, run

from selfgraph import Schema
from selfgraph.extraction.extractor import LLMExtractor
from selfgraph.ids import relation_id
from selfgraph.models import ParsedDocument
from selfgraph.tiers import CEILINGS, LADDERS, LEVELS, PRESETS

ROOT = Path(__file__).resolve().parents[1]


def read(path):
    return (ROOT / path).read_text(encoding="utf-8")


def keys(text):
    return re.findall(r"`([a-z][a-z_0-9]*)`", text)


def row(table, label):
    return next(line.split("|")[2:-1] for line in table.splitlines() if line.startswith(f"| {label} |"))


def glossary():
    return {
        line.split("|")[1].strip(): keys(line.split("|")[2])
        for line in read("docs/naming.md").splitlines()
        if line.startswith("| ") and keys(line.split("|")[2])
    }


def test_documented_names_match_schema_facts_and_tiers():
    names = glossary()
    schema_doc = read("docs/schema.md")
    schema = json.loads(schema_doc.split("```json\n", 1)[1].split("```", 1)[0])
    assert set(names["Schema entity type"] + names["Type aliases"]) <= schema["entities"][0].keys()
    assert set(names["Ontology synonyms"]) <= schema["entities"][-1].keys()
    relation = schema["relations"][0]
    assert set(names["Schema relation type"] + names["Schema relation endpoints"]) <= relation.keys()
    for endpoint in names["Schema relation endpoints"]:
        assert set(names["Allowed endpoint types"]) <= relation[endpoint].keys()
    for concept in ("Type aliases", "Ontology synonyms"):
        assert f"**{concept}.**" in schema_doc

    inserting = read("docs/inserting.md")
    assert "(entity aliases)" in inserting
    facts_section = inserting.split("## From facts", 1)[1]
    facts = json.loads(facts_section.split("```json\n", 1)[1].split("```", 1)[0])
    entity = facts["entities"][0]
    edge = facts["relations"][0]
    entity_keys = names["Entity type and name"] + names["Entity aliases"]
    edge_keys = names["Relation type and entity IDs"]
    assert set(entity_keys) <= entity.keys()
    assert set(edge_keys) <= edge.keys()

    schema_model = Schema.model_validate(schema)
    wire = schema_model.model_dump(by_alias=True)
    assert relation.keys() <= wire["relations"][0].keys()
    assert Schema.model_validate(schema_model.model_dump()).model_dump(by_alias=True) == wire

    async def check_graph(graph):
        await graph.insert.facts(facts)
        stored = await graph.entities.get(entity["id"])
        assert stored is not None
        assert {key: stored.model_dump()[key] for key in entity_keys} == {key: entity[key] for key in entity_keys}
        edge_id = relation_id(*(edge[key] for key in edge_keys))
        stored_edge = await graph.relations.get(edge_id)
        assert stored_edge is not None
        assert {key: stored_edge.model_dump()[key] for key in edge_keys} == {key: edge[key] for key in edge_keys}
        assert graph.tiers["resolution"] == PRESETS[graph.tiers["level"]]["resolution"]

    run(check_graph(fresh_graph("naming")))

    doc = read("docs/tiers.md")
    ladders, presets = doc.split("## What each level picks", 1)
    labels = ("Extraction", "Resolution", "Contradictions", "Retrieval seeds", "Traversal", "Reranking")
    for capability, label in zip(LADDERS, labels, strict=True):
        match = re.search(rf"^\| (?:\[{label}\]\([^)]+\)|{label}) \| ([^|]+)", ladders, re.M)
        assert match, label
        assert keys(match[1]) == names[label] == list(LADDERS[capability])
    assert keys(" ".join(row(presets, "Capability"))) == names["Level"] == list(LEVELS)
    defaults = [PRESETS[level]["resolution"] for level in LEVELS]
    assert keys(" ".join(row(presets, "Resolution"))) == defaults
    ceilings = doc.split("## Cost cap", 1)[1]
    for level in LEVELS:
        label = f"`{level}`" + (" (default)" if level == "max" else "")
        assert keys(row(ceilings, label)[1]) == [CEILINGS[level]["resolution"]]


def test_extraction_prompt_names_match_output_fields():
    names = glossary()
    entity_keys = names["Entity type and name"] + names["Entity aliases"]
    edge_keys = names["Extracted relation or decision step"]
    seen = {}

    class Capture:
        async def generate(self, *, system, user, output):
            (kind,) = output.model_fields
            item = output.model_fields[kind].annotation.__args__[0]
            shape = item.model_json_schema()
            seen[kind] = (system, user, shape)
            return output.model_validate({kind: []})

    extractor = LLMExtractor(Capture())
    asyncio.run(extractor.extract(ParsedDocument(text="Jane works at Acme.", media_type="text/plain")))
    system, user, shape = seen["entities"]
    assert set(keys(system + user)) == set(entity_keys) == set(shape["properties"])
    system, user, shape = seen["relations"]
    assert keys(system + user) == edge_keys
    assert set(edge_keys) <= shape["properties"].keys()
    system, user, shape = seen["decisions"]
    assert keys(re.search(r"\(([^()]*)\) step triples", system + user)[1]) == edge_keys
    step = shape["properties"]["steps"]["items"]["$ref"].rsplit("/", 1)[-1]
    assert set(edge_keys) == set(shape["$defs"][step]["properties"])
    inserting = read("docs/inserting.md")
    assert keys(next(line for line in inserting.splitlines() if line.startswith("The relation pass"))) == edge_keys
