import json
import logging
import time
from pathlib import Path

import pytest
from helpers import cli, fresh_graph, json_file, mcp_session, run

from selfgraph import Schema, ValidationError
from selfgraph._neo4j_schema import to_neo4j
from selfgraph.cli import main

NEO4J = {
    "node_types": [
        {
            "label": "Person",
            "description": "A human",
            "properties": [
                {"name": "name", "type": "STRING", "description": "full name"},
                {"name": "born", "type": "DATE", "description": ""},
                {"name": "home", "type": "POINT", "description": ""},
            ],
            "additional_properties": False,
        },
        "Company",
        {"label": "City", "properties": [{"name": "pop", "type": "INTEGER", "required": True}]},
    ],
    "relationship_types": [
        {"label": "WORKS_FOR", "description": "employment", "properties": [{"name": "since", "type": "FLOAT"}]},
        {"label": "KNOWS"},
    ],
    "patterns": [
        ["Person", "WORKS_FOR", "Company"],
        {"source": "Person", "relationship": "LIVES_IN", "target": "City"},
        ["Company", "LIVES_IN", "City"],
        ["Person", "KNOWS", "Person"],
    ],
    "constraints": [
        {"type": "EXISTENCE", "property_names": ["name"], "node_type": "Person"},
        {"type": "UNIQUENESS", "property_names": ["name"], "node_type": "Person"},
        {"type": "KEY", "property_name": "since", "relationship_type": "WORKS_FOR"},
    ],
    "additional_node_types": False,
    "indexes": [],
}

CANONICAL = {
    "node_types": [
        {
            "label": "Person",
            "description": "A human",
            "aliases": ["Human"],
            "properties": [
                {"name": "name", "type": "STRING", "description": "full name"},
                {"name": "born", "type": "ZONED_DATETIME", "description": ""},
                {"name": "age", "type": "INTEGER", "description": ""},
                {"name": "score", "type": "FLOAT", "description": ""},
                {"name": "active", "type": "BOOLEAN", "description": ""},
            ],
        },
        {"label": "Company", "description": "", "properties": []},
    ],
    "relationship_types": [
        {
            "label": "WORKS_FOR",
            "description": "",
            "properties": [{"name": "role", "type": "STRING", "description": ""}],
        },
        {"label": "KNOWS", "description": "", "properties": []},
    ],
    "patterns": [
        ["Person", "WORKS_FOR", "Company"],
        ["Person", "WORKS_FOR", "Person"],
        ["Person", "KNOWS", "Person"],
    ],
    "constraints": [
        {"type": "EXISTENCE", "property_names": ["name"], "node_type": "Person"},
        {"type": "EXISTENCE", "property_names": ["role"], "relationship_type": "WORKS_FOR"},
    ],
}


@pytest.mark.parametrize(
    ("source", "target", "property_description"),
    [
        ("node_types", "entities", False),
        ("relationship_types", "relations", False),
        ("node_types", "entities", True),
        ("relationship_types", "relations", True),
    ],
)
def test_neo4j_descriptions_require_strings(source, target, property_description):
    field = f"{target}[0].{'properties[0].' if property_description else ''}description"
    for description in (False, 0, {}, [], True, 42, {"text": "bad"}, ["bad"], None, "", "A description", " "):
        body = {"label": "Person" if source == "node_types" else "KNOWS"}
        if property_description:
            body["properties"] = [{"name": "note", "description": description}]
        else:
            body["description"] = description
        data = {source: [body]}
        if description is not None and not isinstance(description, str):
            with pytest.raises(ValidationError) as err:
                Schema.from_neo4j_ontology(data)
            assert err.value.code == "invalid_argument"
            assert err.value.field == field
            assert str(err.value) == f"invalid schema: {field}: expected string"
        else:
            schema = Schema.from_neo4j_ontology(data)
            item = getattr(schema, target)[0]
            if property_description:
                item = item.properties[0]
            assert item.description == (None if description == "" else description)


def test_neo4j_ontology_maps_types_patterns_and_constraints(caplog):
    with caplog.at_level(logging.WARNING, logger="selfgraph"):
        schema = Schema.from_neo4j_ontology(NEO4J)
    person, company, city = schema.entities
    assert (person.name, person.description) == ("Person", "A human")
    assert [(p.name, p.type, p.required, p.description) for p in person.properties] == [
        ("name", "string", True, "full name"),
        ("born", "datetime", False, None),
        ("home", "json", False, None),
    ]
    assert (company.name, company.properties) == ("Company", [])
    assert [(p.name, p.type, p.required) for p in city.properties] == [("pop", "integer", True)]
    works, knows, lives = schema.relations
    assert (works.type, works.description, works.from_.types, works.to.types) == (
        "WORKS_FOR",
        "employment",
        ["Person"],
        ["Company"],
    )
    assert [(p.name, p.type, p.required) for p in works.properties] == [("since", "float", True)]
    assert (knows.from_.types, knows.to.types) == (["Person"], ["Person"])
    assert (lives.type, lives.from_.types, lives.to.types) == ("LIVES_IN", ["Person", "Company"], ["City"])
    assert "Person.home type POINT maps to json" in caplog.text
    dropped = [r.getMessage() for r in caplog.records if "dropped" in r.getMessage()]
    assert len(dropped) == 1
    for key in (
        "additional_node_types",
        "indexes",
        "Person.additional_properties",
        "constraints[1] UNIQUENESS on Person(name)",
        "constraints[2] KEY uniqueness on WORKS_FOR(since)",
    ):
        assert key in dropped[0]


def _person(**body):
    """Build a Neo4j node type labelled Person.

    @param body (Any): the other keys of the node type.
    @return (dict): the node type.
    """
    return {"label": "Person", **body}


@pytest.mark.parametrize(
    ("ontology", "direct", "field"),
    [
        (
            {
                "node_types": [
                    _person(properties=[{"name": "name", "required": True}]),
                    _person(properties=[{"name": "age"}]),
                ]
            },
            {"entities": [{"name": "Person"}, {"name": "Person"}]},
            "entities[1].name",
        ),
        (
            {
                "node_types": [
                    _person(properties=[{"name": "age"}]),
                    _person(properties=[{"name": "name", "required": True}]),
                ]
            },
            {"entities": [{"name": "Person"}, {"name": "Person"}]},
            "entities[1].name",
        ),
        (
            {
                "relationship_types": [
                    {"label": "KNOWS", "properties": [{"name": "since", "required": True}]},
                    {"label": "KNOWS", "properties": [{"name": "note"}]},
                ]
            },
            {"relations": [{"type": "KNOWS"}, {"type": "KNOWS"}]},
            "relations[1].type",
        ),
        (
            {"node_types": ["Person", "Person"]},
            {"entities": [{"name": "Person"}, {"name": "Person"}]},
            "entities[1].name",
        ),
        (
            {"node_types": ["A", "B", "A"]},
            {"entities": [{"name": "A"}, {"name": "B"}, {"name": "A"}]},
            "entities[2].name",
        ),
        (
            {"nodeTypes": ["Person", "Person"]},
            {"entities": [{"name": "Person"}, {"name": "Person"}]},
            "entities[1].name",
        ),
        (
            {"node_types": ["Person", "Person"], "relationship_types": ["KNOWS", "KNOWS"]},
            {"entities": [{"name": "Person"}, {"name": "Person"}], "relations": [{"type": "KNOWS"}, {"type": "KNOWS"}]},
            "entities[1].name",
        ),
        (
            {
                "node_types": ["Person"],
                "relationship_types": ["KNOWS", "KNOWS"],
                "patterns": [["Person", "KNOWS", "Person"]],
            },
            {"relations": [{"type": "KNOWS"}, {"type": "KNOWS"}]},
            "relations[1].type",
        ),
        (
            {
                "node_types": [_person(properties=[{"name": "name"}]), _person()],
                "constraints": [{"type": "EXISTENCE", "node_type": "Person", "property_names": ["name"]}],
            },
            {"entities": [{"name": "Person"}, {"name": "Person"}]},
            "entities[1].name",
        ),
        (
            {"node_types": ["__proto__", "__proto__"]},
            {"entities": [{"name": "__proto__"}, {"name": "__proto__"}]},
            "entities[1].name",
        ),
        (
            {"relationship_types": ["constructor", "constructor"]},
            {"relations": [{"type": "constructor"}, {"type": "constructor"}]},
            "relations[1].type",
        ),
    ],
)
def test_neo4j_import_rejects_duplicate_labels_like_the_direct_schema(ontology, direct, field):
    with pytest.raises(ValidationError) as err:
        Schema.model_validate(direct)
    with pytest.raises(ValidationError) as imported:
        Schema.from_neo4j_ontology(ontology)
    assert imported.value.code == "invalid_argument"
    assert imported.value.field == field
    assert (imported.value.code, imported.value.field, str(imported.value), imported.value.hint) == (
        err.value.code,
        err.value.field,
        str(err.value),
        err.value.hint,
    )


def test_round_trip_preserves_the_mapped_subset_and_camel_case_keys_read(caplog):
    with caplog.at_level(logging.WARNING, logger="selfgraph"):
        schema = Schema.from_neo4j_ontology(CANONICAL)
        assert schema.to_neo4j_ontology() == CANONICAL
    assert Schema.from_neo4j_ontology(schema.to_neo4j_ontology()) == schema
    camel = {
        "nodeTypes": [{"label": "Person", "properties": [{"name": "age", "type": "INTEGER"}]}],
        "relationshipTypes": [{"label": "KNOWS"}],
        "patterns": [["Person", "KNOWS", "Person"]],
        "constraints": [{"type": "EXISTENCE", "nodeType": "Person", "propertyNames": ["age"]}],
    }
    with caplog.at_level(logging.WARNING, logger="selfgraph"):
        schema = Schema.from_neo4j_ontology(camel)
    assert caplog.text == ""
    assert [e.name for e in schema.entities] == ["Person"] and schema.entities[0].properties[0].required
    assert [(r.type, r.from_.types, r.to.types) for r in schema.relations] == [("KNOWS", ["Person"], ["Person"])]


def test_export_warns_about_fields_without_a_neo4j_counterpart(caplog):
    schema = Schema.model_validate(
        {
            "name": "s",
            "entities": [
                {"name": "Person", "parent": "Agent", "properties": [{"name": "blob", "type": "json"}]},
                {"name": "Agent"},
            ],
            "relations": [{"type": "OWNS", "from": {"types": ["Person"], "max_count": 1}}],
        }
    )
    with caplog.at_level(logging.WARNING, logger="selfgraph"):
        out = schema.to_neo4j_ontology()
    assert out["patterns"] == [] and out["node_types"][0]["properties"][0]["type"] == "STRING"
    for key in ("name", "Person.parent", "Person.blob json type", "OWNS endpoint types on one side only", "OWNS.from"):
        assert key in caplog.text


def test_export_names_every_field_it_drops_and_the_round_trip_loses(caplog):
    schema = Schema.model_validate(
        {
            "name": "s",
            "entities": [
                {
                    "name": "Person",
                    "aliases": ["Human"],
                    "synonyms": ["individual"],
                    "certified": True,
                    "mappings": [{"source": "crm", "table": "users"}],
                    "definitions": [{"name": "seniority", "expression": "count(Job)"}],
                },
                {"name": "Company"},
            ],
            "relations": [
                {
                    "type": "OWNS",
                    "synonyms": ["holds"],
                    "certified": True,
                    "from": {"types": ["Person"]},
                    "to": {"types": ["Company"]},
                }
            ],
        }
    )
    with caplog.at_level(logging.WARNING, logger="selfgraph"):
        out = schema.to_neo4j_ontology()
    assert out["node_types"][0]["aliases"] == ["Human"], "aliases are carried, so they are not a loss"
    back = Schema.from_neo4j_ontology(out)
    named = {part.strip() for part in caplog.text.split(":")[-1].split(",")}
    spelled = {"certified": "certified flag"}
    for entity, restored in zip(schema.entities, back.entities, strict=True):
        for field in ("aliases", "synonyms", "certified", "mappings", "definitions"):
            if getattr(entity, field) != getattr(restored, field):
                key = f"{entity.name}.{spelled.get(field, field)}"
                assert key in named, f"{key} was lost without being named"
    for relation, restored in zip(schema.relations, back.relations, strict=True):
        for field in ("aliases", "synonyms", "certified"):
            if getattr(relation, field) != getattr(restored, field):
                key = f"{relation.type}.{spelled.get(field, field)}"
                assert key in named, f"{key} was lost without being named"


def test_invalid_neo4j_ontology_and_schema_objects_raise():
    assert to_neo4j({"entities": [{"name": "Person"}]})["node_types"][0]["label"] == "Person"
    for bad in (None, [], {"entity_types": []}):
        with pytest.raises(ValidationError):
            to_neo4j(bad)
    for bad in (
        [],
        {"node_types": "Person"},
        {"node_types": [{"description": "no label"}]},
        {"node_types": [{"label": "P", "properties": [{"type": "STRING"}]}]},
        {"patterns": [["A", "R"]]},
        {"node_types": [{"label": "P", "aliases": "x"}]},
    ):
        with pytest.raises(ValidationError):
            Schema.from_neo4j_ontology(bad)


def test_neo4j_import_reads_types_ignoring_case_and_refuses_what_it_cannot_read(caplog):
    properties = [{"name": "email", "type": "string"}, {"name": "age", "type": "Integer"}, {"name": "note"}]
    with caplog.at_level(logging.WARNING, logger="selfgraph"):
        schema = Schema.from_neo4j_ontology({"node_types": [{"label": "Person", "properties": properties}]})
    assert [(p.name, p.type) for p in schema.entities[0].properties] == [
        ("email", "string"),
        ("age", "integer"),
        ("note", "string"),
    ]
    assert caplog.messages == ["neo4j ontology: Person.note has no type and is read as STRING"]
    bad = {"node_types": [{"label": "Person", "properties": [{"name": "email", "required": "yes"}]}]}
    with pytest.raises(ValidationError, match=r"^Person.properties\[0\].required must be true or false, got 'yes'$"):
        Schema.from_neo4j_ontology(bad)
    unset = {"node_types": [{"label": "Person", "properties": [{"name": "email", "type": "STRING", "required": None}]}]}
    with pytest.raises(ValidationError, match="required must be true or false, got None") as refused:
        Schema.from_neo4j_ontology(unset)
    assert refused.value.field == "required"
    with pytest.raises(ValidationError) as err:
        Schema.from_neo4j_ontology({"node_types": [{"label": ["Person", "Employee"]}]})
    assert str(err.value) == (
        "node_types[0].label must be one label, got ['Person', 'Employee']; a node type has one label, "
        "and multi-label nodes are not supported"
    )


def test_constraint_property_names_must_be_a_list():
    for bad, name in ((1, "number"), (True, "boolean"), (1.5, "number"), ("age", "string")):
        with pytest.raises(
            ValidationError, match=rf"constraints\[0\]\.property_names must be a list, got {name}"
        ) as exc:
            Schema.from_neo4j_ontology(
                {
                    "node_types": ["Person"],
                    "constraints": [{"type": "EXISTENCE", "node_type": "Person", "property_names": bad}],
                }
            )
        assert exc.value.field == "property_names"


OSSIE = json.loads((Path(__file__).parent / "fixtures" / "ossie.json").read_text())


@pytest.mark.parametrize("name", ["round_trip", "built_in_names"])
def test_ossie_import_is_the_inverse_of_the_export(name):
    schema = Schema.model_validate(OSSIE[name])
    assert Schema.from_ossie(schema.to_ossie()) == (schema, [])


def test_ossie_round_trip_keeps_json_next_to_an_entity_type_called_json():
    schema = Schema.model_validate(OSSIE["json_names"])
    assert Schema.from_ossie(schema.to_ossie()) == (schema, [])


def test_ossie_import_finds_the_exported_json_type_by_its_contents_not_its_name():
    schema, warnings = Schema.from_ossie(OSSIE["two_json_types"])
    assert [prop.type for prop in schema.entities[0].properties] == ["integer", "json"]
    assert warnings == ["value type Json: read as integer"]


def test_editing_an_exported_json_type_leaves_later_exports_and_imports_alone():
    schema = Schema.model_validate(OSSIE["json_names"])
    edited, saved = schema.to_ossie(), json.dumps(schema.to_ossie())
    edited["concepts"][-1]["extends"][0] = "Integer"
    assert json.dumps(schema.to_ossie()) == saved
    assert Schema.from_ossie(json.loads(saved)) == (schema, [])


def test_ossie_import_drops_a_joined_max_count_stricter_than_the_document():
    schema, warnings = Schema.from_ossie(OSSIE["joins"])
    assert schema.relations == Schema.model_validate({"relations": OSSIE["joined"]["relations"]}).relations
    assert warnings == OSSIE["joined"]["warnings"]


def test_ossie_import_reads_a_published_document_and_lists_what_it_drops():
    schema, warnings = Schema.from_ossie(OSSIE["document"])
    assert schema == Schema.model_validate(OSSIE["schema"])
    assert warnings == OSSIE["warnings"]


@pytest.mark.parametrize(("document", "message"), OSSIE["malformed"])
def test_ossie_import_rejects_a_malformed_document(document, message):
    with pytest.raises(ValidationError) as err:
        Schema.from_ossie(document)
    assert (str(err.value), err.value.code) == (message, "invalid_argument")


def test_cli_imports_an_ossie_ontology_with_warnings_on_stderr(capsys, tmp_path):
    path = json_file(tmp_path, "ossie.json", OSSIE["document"])
    assert (
        main(["--store", "sqlite", "--uri", str(tmp_path / "g.db"), "schema", "import", "--from", "ossie", path]) == 0
    )
    out, err = capsys.readouterr()
    assert Schema.model_validate_json(out) == Schema.model_validate(OSSIE["schema"])
    assert all(f"schema import: {warning}" in err for warning in OSSIE["warnings"])


def test_cli_and_mcp_convert_schemas(capsys, tmp_path):
    g = fresh_graph("si")
    imported = cli(g, ["schema", "import", "--from", "neo4j", json_file(tmp_path, "neo.json", CANONICAL)], capsys)
    assert [e["name"] for e in imported["entities"]] == ["Person", "Company"]

    ours = json_file(tmp_path, "schema.json", imported)
    with_schema = fresh_graph("si", schema=Schema.model_validate(imported))
    assert cli(with_schema, ["schema", "export", "--to", "neo4j"], capsys) == CANONICAL
    with pytest.raises(ValidationError):
        cli(g, ["schema", "export", "--to", "neo4j"], capsys)
    assert cli(g, ["schema"], capsys) is None

    with mcp_session("si", schema=ours) as srv:
        assert run(srv.get_schema(format="neo4j")) == CANONICAL
        assert run(srv.get_schema())["entities"][0]["name"] == "Person"


OGS = json.loads((Path(__file__).parent / "fixtures" / "ogs.json").read_text())
OGS_URL = "https://neo4j.com/docs/ontology-graph-spec/3.1.0/schema.json"


def _ogs(**fields):
    return {"schema": OGS_URL, "version": "1", "id": "selfgraph", "nodes": {}, "relationships": {}, **fields}


def test_ogs_round_trip_is_the_inverse_of_the_export():
    schema = Schema.model_validate(OGS["round_trip"])
    assert Schema.from_ogs(schema.to_ogs()) == (schema, [])


def test_ogs_import_reads_a_foreign_document_and_lists_what_it_drops():
    imported, warnings = Schema.from_ogs(OGS["document"])
    assert imported == Schema.model_validate(OGS["schema"])
    assert warnings == OGS["warnings"]


@pytest.mark.parametrize("case", OGS["cases"], ids=lambda case: case["name"])
def test_ogs_import_reads_what_the_document_says(case):
    imported, warnings = Schema.from_ogs(case["document"])
    assert imported == Schema.model_validate(case["schema"])
    assert warnings == case["warnings"]


def test_ogs_export_writes_every_ancestor_and_each_pair_of_types():
    schema = Schema.model_validate(
        {
            "entities": [{"name": "A"}, {"name": "B", "parent": "A"}, {"name": "C", "parent": "B"}],
            "relations": [{"type": "works at", "from": {"types": ["A"], "max_count": 1}, "to": {"types": ["B", "C"]}}],
        }
    )
    document = schema.to_ogs()
    assert document["version"] == "1"
    assert document["nodes"]["C"] == {"labels": {"identifier": "C", "implied": ["B", "A"]}}
    assert document["relationships"] == {
        "WORKS_AT__A__B": {"type": "WORKS_AT", "from": {"node": "A"}, "to": {"node": "B"}},
        "WORKS_AT__A__C": {"type": "WORKS_AT", "from": {"node": "A"}, "to": {"node": "C"}},
    }


def test_ogs_import_joins_relationships_of_one_type():
    joined, warnings = Schema.from_ogs(OGS["joins"])
    assert joined.relations == Schema.model_validate({"relations": OGS["joined"]["relations"]}).relations
    assert warnings == OGS["joined"]["warnings"]


@pytest.mark.parametrize(
    "document",
    [
        OGS["v1"],
        {**OGS["v1"], "schema": "https://neo4j.com/docs/ontology-graph-spec/2.0.0/schema.json"},
        {**OGS["v1"], "schema": "https://neo4j.com/docs/ontology-graph-spec/3.1.0/schema.json"},
    ],
)
def test_ogs_import_reads_versions_1_2_and_3(document):
    imported, warnings = Schema.from_ogs(document)
    expected = (
        OGS["v1_schema"]
        if "/1." in document["schema"] or document["schema"].endswith("/1")
        else {
            **OGS["v1_schema"],
            "entities": [{"name": "Person", "properties": [{"name": "n"}]}],
        }
    )
    assert imported == Schema.model_validate(expected)
    assert "document: left out id" in warnings


def test_ogs_export_logs_each_field_it_leaves_out(caplog):
    schema = Schema.model_validate(
        {
            "entities": [
                {
                    "name": "Person",
                    "synonyms": ["human"],
                    "definitions": [{"name": "Person", "expression": "a human"}],
                    "mappings": [{"source": "https://example.test/person"}, {"table": "people"}],
                    "certified": True,
                    "closed": True,
                    "properties": [{"name": "age", "type": "integer", "minimum": 0, "maximum": 120}],
                }
            ]
        }
    )
    with caplog.at_level(logging.WARNING, logger="selfgraph"):
        schema.to_ogs()
    text = " ".join(record.getMessage() for record in caplog.records)
    for name in ("synonyms", "definitions", "mappings", "certified flag", "closed flag", "age minimum", "age maximum"):
        assert name in text


def test_ogs_export_logs_a_name_or_description_over_the_limit(caplog):
    schema = Schema.model_validate({"name": "n" * 257, "entities": [{"name": "Person", "description": "d" * 8193}]})
    with caplog.at_level(logging.WARNING, logger="selfgraph"):
        schema.to_ogs()
    text = " ".join(record.getMessage() for record in caplog.records)
    assert "name is longer than 256 characters" in text
    assert "Person description is longer than 8192 characters" in text


def test_ogs_export_logs_a_pattern_left_out_when_one_of_is_set(caplog):
    schema = Schema.model_validate(
        {"entities": [{"name": "Person", "properties": [{"name": "code", "enum": ["AB"], "pattern": "[A-Z]{2}"}]}]}
    )
    with caplog.at_level(logging.WARNING, logger="selfgraph"):
        document = schema.to_ogs()
    assert "pattern" not in document["nodes"]["Person"]["properties"]["code"]
    assert any("code pattern" in record.getMessage() for record in caplog.records)


def test_ogs_import_reads_keys_and_types_with_prototype_names():
    schema, warnings = Schema.from_ogs(
        _ogs(nodes={"p": {"label": "Person", "properties": {"constructor": {"type": "constructor"}}}})
    )
    assert schema.entities[0].properties[0].name == "constructor"
    assert schema.entities[0].properties[0].type == "json"
    assert any("type constructor is read as json" in warning for warning in warnings)


def test_ogs_import_drops_counts_on_an_optional_label():
    schema, warnings = Schema.from_ogs(
        _ogs(
            nodes={"p": {"labels": {"identifier": "Person", "optional": ["Vip"]}}},
            relationships={"r": {"type": "HAS", "from": {"label": "Vip", "min_count": 1}, "to": {}}},
        )
    )
    assert schema.relations[0].from_.types == ["Person"]
    assert schema.relations[0].from_.min_count is None
    assert "relationships.r.from: left out min_count, as some nodes may not have label Vip" in warnings


@pytest.mark.parametrize(
    ("pattern", "whole"),
    [("abc", ".*abc.*"), ("^abc", "abc.*"), ("abc$", ".*abc"), ("^abc$", "abc"), (r"abc\$", r".*abc\$.*")],
)
def test_ogs_import_reads_a_pattern_as_a_search(pattern, whole):
    schema, warnings = Schema.from_ogs(
        _ogs(nodes={"p": {"label": "Person", "properties": {"code": {"type": "STRING", "pattern": pattern}}}})
    )
    assert schema.entities[0].properties[0].pattern == whole
    assert not any("pattern" in warning for warning in warnings)


def test_ogs_import_accepts_every_document_the_export_writes():
    schema = Schema.model_validate(
        {"version": "  ", "entities": [{"name": "P", "properties": [{"name": "e", "enum": [""]}]}]}
    )
    imported, warnings = Schema.from_ogs(schema.to_ogs())
    assert imported.version == "  "
    assert imported.entities[0].properties[0].enum == [""]
    assert warnings == []


def test_ogs_import_keeps_the_first_alias_and_warns_about_the_other():
    schema, warnings = Schema.from_ogs(
        _ogs(
            nodes={"a": {"label": "A", "aliases": ["Bee"]}, "b": {"label": "B", "aliases": ["Bee"]}},
            relationships={
                "r1": {"type": "R1", "from": {}, "to": {}, "aliases": ["Same"]},
                "r2": {"type": "R2", "from": {}, "to": {}, "aliases": ["Same"]},
            },
        )
    )
    assert schema.entities[0].aliases == ["Bee"] and schema.entities[1].aliases == []
    assert schema.relations[0].aliases == ["Same"] and schema.relations[1].aliases == []
    assert "nodes.b: left out alias Bee, as A already has it" in warnings
    assert "relationships.r2: left out alias Same, as R1 already has it" in warnings


def test_ogs_export_keeps_a_property_named_dunder_proto():
    schema = Schema.model_validate({"entities": [{"name": "P", "properties": [{"name": "__proto__"}]}]})
    document = json.loads(json.dumps(schema.to_ogs()))
    assert "__proto__" in document["nodes"]["P"]["properties"]
    imported, warnings = Schema.from_ogs(document)
    assert imported.entities[0].properties[0].name == "__proto__"
    assert warnings == []


def test_ogs_import_joins_sure_and_optional_matches_of_one_label():
    schema, warnings = Schema.from_ogs(
        _ogs(
            nodes={
                "p": {"labels": {"identifier": "Person"}},
                "e": {"labels": {"identifier": "Employee", "optional": ["Person"]}},
            },
            relationships={"r": {"type": "HAS", "from": {"label": "Person", "min_count": 1}, "to": {}}},
        )
    )
    assert schema.relations[0].from_.types == ["Person", "Employee"]
    assert schema.relations[0].from_.min_count is None
    assert "relationships.r.from: left out min_count, as some nodes may not have label Person" in warnings
    by_node, node_warnings = Schema.from_ogs(
        _ogs(
            nodes={
                "p": {"labels": {"identifier": "Person"}},
                "e": {"labels": {"identifier": "Employee", "optional": ["Person"]}},
            },
            relationships={"r": {"type": "HAS", "from": {"node": "p", "min_count": 1}, "to": {}}},
        )
    )
    assert by_node.relations[0].from_.types == ["Person"]
    assert by_node.relations[0].from_.min_count == 1
    assert not any("min_count" in warning for warning in node_warnings)


def test_ogs_import_keeps_the_count_of_an_end_given_by_its_label():
    nodes = {"p": {"label": "Person"}, "c": {"label": "Company"}}
    ends = {"from": {"label": "Person", "max_count": 1}, "to": {"label": "Company", "count": 2}}
    schema, warnings = Schema.from_ogs(_ogs(nodes=nodes, relationships={"r": {"type": "HAS", **ends}}))
    relation = schema.relations[0]
    assert (relation.from_.types, relation.from_.max_count) == (["Person"], 1)
    assert (relation.to.types, relation.to.min_count, relation.to.max_count) == (["Company"], 2, 2)
    assert warnings == []


def test_ogs_import_drops_a_joined_count_when_no_node_declares_the_label():
    schema, warnings = Schema.from_ogs(
        _ogs(
            relationships={
                "r1": {"type": "LINKS", "from": {"label": "A", "max_count": 1}, "to": {"label": "B"}},
                "r2": {"type": "LINKS", "from": {"label": "A", "max_count": 1}, "to": {"label": "C"}},
            }
        )
    )
    assert schema.relations[0].from_.types == ["A"]
    assert schema.relations[0].from_.max_count is None
    assert schema.relations[0].to.types == ["B", "C"]
    assert any("from.max_count" in warning for warning in warnings)


def test_ogs_import_reports_a_bad_type_before_a_bad_one_of():
    with pytest.raises(ValidationError, match=r"nodes.p.properties.n.type must be a string, got 1"):
        Schema.from_ogs(_ogs(nodes={"p": {"label": "P", "properties": {"n": {"type": 1, "one_of": "x"}}}}))


def _ogs_timed(size, one_type):
    nodes = {f"n{i}": {"label": f"N{i}"} for i in range(size)}
    relationships = {
        f"r{i}": {
            "type": "T" if one_type else f"T{i}",
            "from": {"label": f"N{i}"},
            "to": {"label": f"N{(i + 1) % size}"},
            "properties": {"shared": {"type": "INTEGER"}},
        }
        for i in range(size)
    }
    return _ogs(nodes=nodes, relationships=relationships)


def _ogs_wide(size):
    nodes = {f"n{i}": {"labels": {"identifier": f"N{i}", "implied": ["Base"]}} for i in range(size)}
    ends = {"from": {"label": "Base"}, "to": {"label": "Base"}}
    return _ogs(nodes=nodes, relationships={"r1": {"type": "R", **ends}, "r2": {"type": "R", **ends}})


def _ogs_deep(size):
    names = [f"N{i}" for i in range(size)]
    return _ogs(nodes={name: {"labels": {"identifier": name, "implied": names[:i]}} for i, name in enumerate(names)})


def _ogs_map_seconds(document, runs=1):
    """Measure the CPU time of an import; runs makes a small one outlast the 16 ms clock ticks of Windows.

    @param document (dict): the OGS document.
    @param runs (int): how many times to import it.
    @return (float): the CPU seconds per import.
    """
    from selfgraph._ogs import from_ogs

    started = time.process_time()
    for _ in range(runs):
        from_ogs(document)
    return (time.process_time() - started) / runs


def test_ogs_import_join_grows_with_the_number_of_relationships():
    for one_type in (False, True):
        small = min(_ogs_map_seconds(_ogs_timed(400, one_type), runs=20) for _ in range(3))
        large = min(_ogs_map_seconds(_ogs_timed(4000, one_type)) for _ in range(3))
        assert large < small * 40


def test_ogs_import_grows_with_the_types_at_an_end():
    small = min(_ogs_map_seconds(_ogs_wide(400), runs=20) for _ in range(3))
    large = min(_ogs_map_seconds(_ogs_wide(4000)) for _ in range(3))
    assert large < small * 40


def test_ogs_import_grows_with_the_labels_of_a_deep_hierarchy():
    small = min(_ogs_map_seconds(_ogs_deep(50), runs=20) for _ in range(3))
    large = min(_ogs_map_seconds(_ogs_deep(200)) for _ in range(3))
    assert large < small * 90


@pytest.mark.parametrize(("document", "message"), OGS["malformed"])
def test_ogs_import_rejects_a_malformed_document(document, message):
    with pytest.raises(ValidationError) as err:
        Schema.from_ogs(document)
    assert (str(err.value), err.value.code) == (message, "invalid_argument")


def test_cli_and_mcp_convert_ogs_schemas(capsys, tmp_path):
    path = json_file(tmp_path, "ogs.json", OGS["document"])
    assert main(["--store", "sqlite", "--uri", str(tmp_path / "g.db"), "schema", "import", "--from", "ogs", path]) == 0
    out, err = capsys.readouterr()
    imported = Schema.model_validate_json(out)
    assert imported == Schema.model_validate(OGS["schema"])
    assert all(f"schema import: {warning}" in err for warning in OGS["warnings"])
    schema = Schema.model_validate(OGS["round_trip"])
    ours = json_file(tmp_path, "schema.json", schema.model_dump(by_alias=True))
    with_schema = fresh_graph("ogs", schema=schema)
    assert cli(with_schema, ["schema", "export", "--to", "ogs"], capsys) == schema.to_ogs()
    with mcp_session("ogs", schema=ours) as srv:
        assert run(srv.get_schema(format="ogs")) == schema.to_ogs()
