import io
import json
import re
import sys
from importlib.util import module_from_spec, spec_from_file_location

import pytest
from helpers import fresh_graph, run

import selfgraph.cli as cli
from selfgraph import Schema, ValidationError, __version__
from selfgraph.schema_codegen import generate_schema_types

SCHEMA = {
    "entities": [{"name": "Person", "properties": [{"name": "age", "type": "integer", "required": True}]}],
    "relations": [{"type": "knows", "properties": [{"name": "since-date", "type": "datetime"}]}],
}


def test_schema_codegen_cli_golden(tmp_path, capsys, monkeypatch):
    def no_connection(*args, **kwargs):
        pytest.fail("code generation opened a store")

    monkeypatch.setattr(cli, "build_graph", no_connection)
    path = tmp_path / "schema.json"
    path.write_text(json.dumps(SCHEMA))
    for source in (str(path), "-"):
        monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(SCHEMA)))
        assert cli.main(["schema", "codegen", source]) == 0
        assert capsys.readouterr().out == GOLDEN.replace("VERSION", __version__)
    assert generate_schema_types(Schema.model_validate(SCHEMA)) == GOLDEN.replace("VERSION", __version__)
    generated = tmp_path / "graph_models.py"
    generated.write_text(GOLDEN.replace("VERSION", __version__))
    assert cli.main(["schema", "codegen", str(path), "--check", str(generated)]) == 0
    assert capsys.readouterr().out == ""
    path.write_text(json.dumps({**SCHEMA, "version": "2"}))
    assert cli.main(["schema", "codegen", str(path), "--check", str(generated)]) == 2
    assert f"{str(generated)!r} is out of date; run schema codegen again" in capsys.readouterr().err


def test_generated_names_do_not_depend_on_schema_order():
    def names(*types):
        return re.findall(r"^class (\w+):", generate_schema_types({"entities": [{"name": t} for t in types]}), re.M)

    assert names("人", "会社") == ["TypeU4EBA", "TypeU4F1AU793E"]
    assert names("会社", "人") == ["TypeU4F1AU793E", "TypeU4EBA"]


def test_generated_models_roundtrip(tmp_path, monkeypatch):
    schema = {
        "entities": [
            {"name": "Being", "properties": [{"name": "age", "type": "integer", "required": True}]},
            {"name": "Person", "parent": "Being", "properties": [{"name": "size", "enum": ["s", "l"]}]},
            {"name": "Person Properties", "properties": [{"name": "metadata", "type": "json"}]},
            {"name": "Tag"},
        ],
        "relations": [
            {
                "type": "person",
                "from": {"types": ["Being"]},
                "to": {"types": ["Person"]},
                "properties": [{"name": "since-date", "type": "datetime", "required": True}],
            }
        ],
    }
    path = tmp_path / "generated.py"
    path.write_text(generate_schema_types(schema))
    spec = spec_from_file_location("generated", path)
    generated = module_from_spec(spec)
    monkeypatch.setitem(sys.modules, "generated", generated)
    spec.loader.exec_module(generated)
    person = generated.Person
    knows = generated.Person2
    assert person.__annotations__["properties"].__required_keys__ == {"age"}
    assert generated.PersonProperties2.__annotations__["properties"].__optional_keys__ == {"metadata"}
    assert generated.PersonId.__supertype__ is generated.BeingId
    assert (knows.__annotations__["from_entity"], knows.__annotations__["to_entity"]) == (
        generated.BeingId,
        generated.PersonId,
    )

    async def exercise(graph):
        with pytest.raises(ValidationError, match="missing required property 'age'") as rejected:
            await person.create(graph, "Rejected", {})
        assert rejected.value.code == "schema_violation"
        assert await graph.entities.get("person:rejected") is None
        with pytest.raises(ValidationError, match=r"'size' should be one of \['s', 'l'\]"):
            await person.create(graph, "Rejected", {"age": 1, "size": "m"})
        with pytest.raises(ValidationError, match="entity Person property 'agee' is not declared") as undeclared:
            await person.create(graph, "Rejected", {"age": 1, "agee": 2})
        assert undeclared.value.code == "schema_violation"
        assert [v.code for v in undeclared.value.violations] == ["undeclared_property"]
        assert (await generated.Tag.create(graph, "Urgent")).id == "tag:urgent"
        ada = await person.create(graph, "Ada", {"age": 42})
        bea = await graph.entities.create("Bea", "Person", properties={"age": 37.0})
        assert (await person.get(graph, ada.id)).properties == {"age": 42}
        assert type((await person.get(graph, bea.id)).properties["age"]) is int
        assert await person.get(graph, "person:missing") is None
        parent = await graph.entities.create("Parent", "Being", properties={"age": 70})
        assert await person.get(graph, parent.id) is None
        legacy = await graph.entities.create("Legacy", "Person")
        with pytest.raises(ValidationError, match="missing required property 'age'"):
            await person.get(graph, legacy.id)
        with pytest.raises(ValidationError, match="should be datetime"):
            await knows.create(graph, ada.id, bea.id, {"since-date": "invalid"})
        edge = await knows.create(graph, ada.id, bea.id, {"since-date": "2024-05-01"})
        assert (await knows.get(graph, edge.id)).properties == {"since-date": "2024-05-01"}

    run(exercise(fresh_graph("codegen", schema=schema, schema_mode="off")))


GOLDEN = """# Generated by selfgraph VERSION schema codegen from schema 351721878bbf5cf210a9060d. Do not edit:
# `selfgraph schema codegen SCHEMA --check FILE` fails when this file is out of date.
from dataclasses import dataclass
from typing import Literal, NewType, cast

from typing_extensions import NotRequired, TypedDict

from selfgraph import PropertySpec, SelfGraph
from selfgraph.models import JsonValue
from selfgraph.schema_codegen import check_generated_properties


PersonId = NewType('PersonId', str)


PersonProperties = TypedDict('PersonProperties', {
    'age': int,
})
_Person_specs: list[PropertySpec] = [
    PropertySpec(name='age', type='integer', required=True),
]


@dataclass
class Person:
    id: PersonId
    type: Literal['Person']
    name: str
    properties: PersonProperties

    @staticmethod
    async def create(graph: SelfGraph, name: str, properties: PersonProperties) -> "Person":
        checked = check_generated_properties('entity', 'Person', properties, _Person_specs, closed=True)
        value = await graph.entities.create(name, 'Person', properties=checked)
        return Person(PersonId(value.id), 'Person', value.name, cast(PersonProperties, value.properties))

    @staticmethod
    async def get(graph: SelfGraph, id: str) -> "Person | None":
        value = await graph.entities.get(id)
        if value is None or value.type != 'Person':
            return None
        checked = check_generated_properties('entity', id, value.properties, _Person_specs)
        return Person(PersonId(value.id), 'Person', value.name, cast(PersonProperties, checked))


KnowsProperties = TypedDict('KnowsProperties', {
    'since-date': NotRequired[str | None],
})
_Knows_specs: list[PropertySpec] = [
    PropertySpec(name='since-date', type='datetime', required=False),
]


@dataclass
class Knows:
    id: str
    type: Literal['KNOWS']
    from_entity: str
    to_entity: str
    properties: KnowsProperties

    @staticmethod
    async def create(graph: SelfGraph, from_entity: str, to_entity: str, properties: KnowsProperties | None = None) -> "Knows":
        checked = check_generated_properties('relation', 'KNOWS', properties, _Knows_specs, closed=True)
        value = await graph.relations.create(from_entity, 'KNOWS', to_entity, properties=checked)
        return Knows(value.id, 'KNOWS', value.from_entity, value.to_entity, cast(KnowsProperties, value.properties))

    @staticmethod
    async def get(graph: SelfGraph, id: str) -> "Knows | None":
        value = await graph.relations.get(id)
        if value is None or value.type != 'KNOWS':
            return None
        checked = check_generated_properties('relation', id, value.properties, _Knows_specs)
        return Knows(value.id, 'KNOWS', value.from_entity, value.to_entity, cast(KnowsProperties, checked))
"""
