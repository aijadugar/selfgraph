import json

import pytest
from helpers import (
    FakeLLM,
    cli_error,
    fresh_graph,
    json_file,
    kuzu_main,
    mcp_session,
    new_graph,
    run,
    store_settings,
    unique_ns,
)

import selfgraph.mcp.server as srv
from selfgraph import EntityInput, Extraction, Schema, ValidationError, ids, models
from selfgraph.models import as_input, suggest_key
from selfgraph.runtime import build_graph, settings_from_env
from selfgraph.schema import as_schema, render_schema_catalog, validate_against_schema

TYPES_SPEC = {
    "entities": [
        {
            "name": "Thing",
            "properties": [
                {"name": "b", "type": "boolean"},
                {"name": "j", "type": "json"},
                {"name": "f", "type": "float"},
                {"name": "i", "type": "integer"},
                {"name": "s", "type": "string"},
            ],
        }
    ],
}

SPEC = {
    "name": "test",
    "entities": [
        {
            "name": "Person",
            "description": "a human",
            "aliases": ["user"],
            "properties": [{"name": "age", "type": "integer", "required": True}, {"name": "score", "type": "float"}],
        },
        {"name": "Manager", "parent": "Person"},
        {"name": "Company", "aliases": ["org"], "properties": [{"name": "founded", "type": "datetime"}]},
    ],
    "relations": [
        {
            "type": "WORKS_AT",
            "from": {"types": ["Person"], "max_count": 1},
            "to": {"types": ["Company"], "min_count": 1},
        },
        {"type": "KNOWS", "aliases": ["is friends with"], "from": {"types": ["Person"]}, "to": {"types": ["Person"]}},
    ],
}


def warnings(spec, facts):
    return validate_against_schema(Extraction.model_validate(facts), Schema.model_validate(spec))


def codes(spec, facts):
    return [w.code for w in warnings(spec, facts)]


def test_parse_fills_defaults_and_as_schema_passes_through():
    parsed = Schema.model_validate(SPEC)
    prop = parsed.entities[0].properties[0]
    assert (prop.name, prop.type, prop.required) == ("age", "integer", True)
    assert parsed.entities[1].parent == "Person"
    assert (parsed.relations[0].from_.types, parsed.relations[0].from_.max_count) == (["Person"], 1)
    assert as_schema(parsed) is parsed
    assert as_schema(SPEC) == parsed
    assert as_schema(None) is None


def _e(eid, type_, **props):
    return {"id": eid, "type": type_, "name": eid.split(":")[1].upper(), **({"properties": props} if props else {})}


def _o(*entities, rels=()):
    return {
        "entities": list(entities),
        "relations": [dict(zip(("from_entity", "type", "to_entity", "id"), rel, strict=False)) for rel in rels],
    }


PERSON_P = _e("person:p", "Person", age=1)
COMPANY_C = _e("company:c", "Company")
ANY_ENDS = {"entities": [{"name": "Person"}, {"name": "Company"}], "relations": [{"type": "RELATES_TO"}]}


@pytest.mark.parametrize(
    ("spec", "facts", "expected"),
    [
        (
            SPEC,
            _o(_e("manager:m", "Manager", age=30), _e("org:o", "org"), rels=[("manager:m", "works at", "org:o")]),
            [],
        ),
        (
            SPEC,
            _o(_e("person:p", "Person", score="high"), _e("company:c", "Company", founded=5)),
            ["missing_required_property", "property_type_mismatch", "property_type_mismatch"],
        ),
        (SPEC, _o(PERSON_P, rels=[("person:p", "LIKES", "person:p")]), ["unknown_relation_type"]),
        (SPEC, _o(COMPANY_C, rels=[("company:c", "WORKS_AT", "company:c")]), ["endpoint_type_violation"]),
        (
            SPEC,
            _o(PERSON_P, COMPANY_C, rels=[("person:p", "WORKS_AT", "company:c", f"relation:{x}") for x in "ab"]),
            ["cardinality_violation"],
        ),
        ({}, _o(_e("thing:x", "Whatever"), rels=[("thing:x", "ANYTHING", "thing:x")]), []),
        (ANY_ENDS, _o(PERSON_P, COMPANY_C, rels=[("person:p", "RELATES_TO", "company:c")]), []),
        (
            TYPES_SPEC,
            _o(
                _e("thing:a", "Thing", b=True, j={"x": [1, 2]}, f=3, i=7, s="hi"),
                _e("thing:b", "Thing", b=None, i=None),
            ),
            [],
        ),
        (TYPES_SPEC, _o(_e("thing:c", "Thing", i=3.0)), []),
        (TYPES_SPEC, _o(_e("thing:d", "Thing", i=-0.0)), []),
        (TYPES_SPEC, _o(_e("thing:g", "Thing", i=float(2**53 - 1))), []),
        (TYPES_SPEC, _o(_e("thing:x", "Thing", b="yes", f="big", i=True, s=5, j=42)), ["property_type_mismatch"] * 4),
    ],
    ids=[
        "aliases-and-parent",
        "required-then-type-order",
        "unknown-relation",
        "endpoint-type",
        "above-max",
        "empty-schema",
        "empty-endpoint",
        "valid-property-types",
        "whole-float-is-integer",
        "negative-zero-is-integer",
        "largest-safe-whole-float-accepted",
        "bad-property-types",
    ],
)
def test_validation_codes(spec, facts, expected):
    assert codes(spec, facts) == expected


@pytest.mark.parametrize("value", [1e21, -1e20], ids=["positive", "negative"])
def test_unsafe_whole_float_rejected_in_extraction(value):
    with pytest.raises(ValidationError, match="outside the safe range"):
        Extraction.model_validate(_o(_e("thing:e", "Thing", i=value)))


def test_render_catalog():
    entities, relations = render_schema_catalog(Schema.model_validate(SPEC))
    assert entities == (
        "Extract entities using these known types where they fit:\n"
        "- Person: a human. aliases: user\n"
        "- Manager: no description\n"
        "- Company: no description. aliases: org"
    )
    listed, rules = relations.rsplit("\n", 1)
    assert listed == "Known relationship types:\n- WORKS_AT (Person -> Company)\n- KNOWS (Person -> Person)"
    assert rules.startswith("Only extract a relationship that the text itself states; ")
    assert rules.endswith("use a short type of your own instead of the nearest listed one.")
    assert render_schema_catalog(Schema.model_validate({"entities": SPEC["entities"]}))[1] == ""
    assert render_schema_catalog(Schema.model_validate({})) == ("", "")


@pytest.mark.parametrize(
    ("relation_ids", "count"),
    [(["relation:a", "relation:a"], 1), (["relation:a", "relation:b"], 2)],
    ids=["repeated-id-counts-once", "different-ids-count-twice"],
)
def test_cardinality_counts_distinct_relation_ids(relation_ids, count):
    spec = {"relations": [{"type": "WORKS_AT", "from": {"max_count": 1}, "to": {"max_count": 1}}]}
    facts = _o(rels=[("person:p", "WORKS_AT", "company:c", rid) for rid in relation_ids])
    found = warnings(spec, facts)
    assert [w.code for w in found] == ([] if count == 1 else ["cardinality_violation"] * 2)
    assert [w.message for w in found] == (
        []
        if count == 1
        else [
            "person:p has 2 WORKS_AT (from) in this insert, above max 1",
            "company:c has 2 WORKS_AT (to) in this insert, above max 1",
        ]
    )


def test_insert_schema_modes_per_graph_and_per_call():
    g = new_graph()
    schema = {
        "entities": [{"name": "Person", "properties": [{"name": "age", "type": "integer", "required": True}]}],
        "relations": [{"type": "KNOWS", "from": {"types": ["Person"]}, "to": {"types": ["Person"]}}],
    }
    facts = {
        "entities": [{"id": "person:schemaguy", "type": "Person", "name": "Schema Guy"}],
        "relations": [{"from_entity": "person:schemaguy", "type": "LIKES", "to_entity": "person:schemaguy"}],
    }
    warned_codes = ["missing_required_property", "unknown_relation_type"]
    assert [w.code for w in run(g.insert.facts(facts, schema=schema)).warnings] == warned_codes
    assert run(g.entities.get("person:schemaguy")) is not None

    with pytest.raises(ValidationError):
        run(g.insert.facts(facts, schema=schema, schema_mode="strict"))

    quiet = run(g.insert.facts(facts, schema=schema, schema_mode="off"))
    assert quiet.warnings == []

    graph_level = new_graph(schema=schema)
    assert graph_level.schema == Schema.model_validate(schema)
    assert [w.code for w in run(graph_level.insert.facts(facts)).warnings] == warned_codes
    assert run(graph_level.insert.facts(facts, schema_mode="off")).warnings == []
    strict = new_graph(schema=schema, schema_mode="strict")
    with pytest.raises(ValidationError):
        run(strict.insert.facts(facts))


def test_schema_catalog_injected_into_extraction_prompt():
    llm = FakeLLM()
    g = new_graph(llm=llm, schema=SPEC)
    run(g.insert.text("Jane manages Acme."))
    prompts = "\n".join(system + user for _name, system, user in llm.calls)
    assert "Extract entities using these known types" in prompts
    assert "Known relationship types:" in prompts
    assert "use a short type of your own" in prompts
    bare = FakeLLM()
    run(new_graph(llm=bare).insert.text("Jane manages Acme."))
    assert "use a short type of your own" not in "\n".join(system + user for _name, system, user in bare.calls)


def test_invalid_schema_and_mode_raise_validation_error():
    with pytest.raises(ValidationError, match="invalid schema"):
        as_schema({"entities": [{"description": "no name"}]})
    with pytest.raises(ValidationError, match="schema_mode"):
        new_graph(schema_mode="loud")
    g = new_graph()
    with pytest.raises(ValidationError, match="schema_mode"):
        run(g.insert.facts({"entities": []}, schema=SPEC, schema_mode="loud"))


@pytest.mark.parametrize(
    ("spec", "message"),
    [
        ({"entities": [{"name": "Person"}, {"name": "person"}]}, "entities[1].name: duplicate entity type 'person'"),
        (
            {"entities": [{"name": "Person"}, {"name": "Company", "aliases": ["Person"]}]},
            "entities[1].aliases[0]: 'Person' is already a name or alias of entity type 'Person'",
        ),
        (
            {"entities": [{"name": "Company", "aliases": ["person"]}, {"name": "Person"}]},
            "entities[0].aliases[0]: 'person' is already a name or alias of entity type 'Person'",
        ),
        (
            {"entities": [{"name": "Company", "aliases": ["org"]}, {"name": "Team", "aliases": ["Org"]}]},
            "entities[1].aliases[0]: 'Org' is already a name or alias of entity type 'Company'",
        ),
        (
            {"entities": [{"name": "Straße"}, {"name": "Company", "aliases": ["STRASSE"]}]},
            "entities[1].aliases[0]: 'STRASSE' is already a name or alias of entity type 'Straße'",
        ),
        (
            {"entities": [{"name": "Statute", "synonyms": ["law"]}, {"name": "Regulation", "synonyms": ["Law"]}]},
            "entities[1].synonyms[0]: 'Law' is already a name, alias, or synonym of entity type 'Statute'",
        ),
        (
            {"entities": [{"name": "Drug", "synonyms": ["patient"]}, {"name": "Patient"}]},
            "entities[0].synonyms[0]: 'patient' is already a name, alias, or synonym of entity type 'Patient'",
        ),
        (
            {"entities": [{"name": "Company", "aliases": ["org"]}, {"name": "Team", "synonyms": ["Org"]}]},
            "entities[1].synonyms[0]: 'Org' is already a name, alias, or synonym of entity type 'Company'",
        ),
        (
            {"relations": [{"type": "WORKS_AT"}, {"type": "OWNS", "aliases": ["works at"]}]},
            "relations[1].aliases[0]: 'works at' is already a name or alias of relation type 'WORKS_AT'",
        ),
        (
            {"relations": [{"type": "OWNS", "aliases": ["works-at"]}, {"type": "WORKS_AT"}]},
            "relations[0].aliases[0]: 'works-at' is already a name or alias of relation type 'WORKS_AT'",
        ),
        (
            {
                "relations": [
                    {"type": "OWNS", "aliases": ["employed by"]},
                    {"type": "WORKS_AT", "aliases": ["employed-by"]},
                ]
            },
            "relations[1].aliases[0]: 'employed-by' is already a name or alias of relation type 'OWNS'",
        ),
        ({"entities": [{"name": "A"}, {"name": "B", "parent": "X"}]}, "entities[1].parent: unknown type 'X'"),
        (
            {"entities": [{"name": "A", "parent": "B"}, {"name": "B", "parent": "A"}]},
            "entities[0].parent: parent cycle 'A' -> 'B' -> 'A'",
        ),
        ({"entities": [{"name": "A", "parent": "A"}]}, "entities[0].parent: parent cycle 'A' -> 'A'"),
        (
            {"relations": [{"type": "WORKS_AT"}, {"type": "works at"}]},
            "relations[1].type: duplicate relation type 'works at'",
        ),
        (
            {"entities": [{"name": "A"}], "relations": [{"type": "R", "to": {"types": ["A", "B"]}}]},
            "relations[0].to.types[1]: unknown type 'B'",
        ),
        ({"entities": [{"name": "  "}]}, "entities[0].name: must be a non-empty string, got '  '"),
        (
            {"entities": [{"name": "Person", "properties": [{"name": " "}]}]},
            "entities[0].properties[0].name: must be a non-empty string, got ' '",
        ),
        ({"relations": [{"type": "  "}]}, "relations[0].type: must be a non-empty string, got '  '"),
        ({"relations": [{"type": "R", "from": {"max_count": 0}}]}, "relations[0].from.max_count: must be >= 1"),
        ({"relations": [{"type": "R", "to": {"min_count": -1}}]}, "relations[0].to.min_count: must be >= 0"),
        ({"relations": [{"type": "R", "from": {"max_count": 1.5}}]}, "relations[0].from.max_count: expected integer"),
        ({"relations": [{"type": "R", "to": {"min_count": True}}]}, "relations[0].to.min_count: expected number"),
        ({"relations": [{"type": "R", "from": {"max_count": "1"}}]}, "relations[0].from.max_count: expected number"),
        (
            {"relations": [{"type": "R", "from": {"max_count": 2**53}}]},
            "relations[0].from.max_count: must be <= 9007199254740991",
        ),
        (
            {"relations": [{"type": "R", "to": {"min_count": 1e20}}]},
            "relations[0].to.min_count: must be <= 9007199254740991",
        ),
        (
            {"relations": [{"type": "R", "from": {"min_count": 2, "max_count": 1}}]},
            "relations[0].from.min_count: min_count 2 is greater than max_count 1",
        ),
    ],
)
def test_inconsistent_schemas_are_rejected_with_a_path(spec, message):
    for build in (as_schema, Schema.model_validate, lambda data: Schema(**data)):
        with pytest.raises(ValidationError) as err:
            build(spec)
        assert str(err.value) == f"invalid schema: {message}"
        assert (err.value.code, err.value.field) == ("invalid_argument", message.split(": ")[0])


def test_schema_rejects_duplicate_and_retyped_properties_and_blank_aliases():
    person = {"name": "Person", "properties": [{"name": "age", "type": "string"}]}
    cases = [
        (
            {"entities": [{"name": "Person", "properties": [{"name": "age"}, {"name": "age", "type": "integer"}]}]},
            "entities[0].properties[1].name: duplicate property 'age'",
        ),
        (
            {"relations": [{"type": "R", "properties": [{"name": "since"}, {"name": "since"}]}]},
            "relations[0].properties[1].name: duplicate property 'since'",
        ),
        (
            {"entities": [{"name": "Person", "aliases": [""]}]},
            "entities[0].aliases[0]: must be a non-empty string, got ''",
        ),
        (
            {"relations": [{"type": "R", "aliases": [" "]}]},
            "relations[0].aliases[0]: must be a non-empty string, got ' '",
        ),
        (
            {"entities": [{"name": "Person", "synonyms": ["human", ""]}]},
            "entities[0].synonyms[1]: must be a non-empty string, got ''",
        ),
        (
            {"relations": [{"type": "R", "synonyms": ["of the"]}]},
            "relations[0].synonyms[0]: has no word other than a stopword, so no question can match it, got 'of the'",
        ),
        (
            {"entities": [{"name": "Person", "definitions": [{"name": "n", "expression": "e", "synonyms": ["-"]}]}]},
            "entities[0].definitions[0].synonyms[0]: has no word other than a stopword, so no question can match it, "
            "got '-'",
        ),
        ({"entities": [{"name": "Person", "mappings": [{}]}]}, "entities[0].mappings[0]: needs a source or a table"),
        (
            {"entities": [{"name": "Person", "mappings": [{"table": "t"}, {"column": "c"}]}]},
            "entities[0].mappings[1]: needs a source or a table",
        ),
        (
            {
                "entities": [
                    person,
                    {"name": "Employee", "parent": "Person", "properties": [{"name": "age", "type": "integer"}]},
                ]
            },
            "entities[1].properties[0].type: property 'age' is 'string' in parent type 'Person', got 'integer'",
        ),
        (
            {
                "entities": [
                    {"name": "Manager", "parent": "Employee", "properties": [{"name": "age", "type": "float"}]},
                    {"name": "Employee", "parent": "Person"},
                    person,
                ]
            },
            "entities[0].properties[0].type: property 'age' is 'string' in parent type 'Employee', got 'float'",
        ),
    ]
    for spec, message in cases:
        with pytest.raises(ValidationError) as err:
            as_schema(spec)
        assert str(err.value) == f"invalid schema: {message}"
        assert err.value.field == message.split(":")[0]
    child = {"name": "Employee", "parent": "Person", "properties": [{"name": "age", "required": True}]}
    assert as_schema({"entities": [person, child]}).entities[1].properties[0].required is True


def test_symbol_only_relation_alias_is_rejected():
    spec = {"relations": [{"type": "WORKS_AT", "aliases": ["employed by", "!!!"]}]}
    with pytest.raises(ValidationError) as err:
        as_schema(spec)
    assert err.value.code == "invalid_argument"
    assert err.value.field == "relations[0].aliases[1]"
    assert str(err.value) == "relation type cannot be empty; use a verb phrase, e.g. 'works at' or 'WORKS_AT'"


@pytest.mark.parametrize(
    ("spec", "lines"),
    [
        (
            {"relations": [{"type": "R", "from": {"max_count": -(2**53)}}]},
            ["relations[0].from.max_count: must be >= -9007199254740991", "relations[0].from.max_count: must be >= 1"],
        ),
        (
            {"relations": [{"type": "R", "to": {"min_count": -1e20}}]},
            ["relations[0].to.min_count: must be >= -9007199254740991", "relations[0].to.min_count: must be >= 0"],
        ),
        (
            {"relations": [{"type": "R", "from": {"min_count": 2**53, "max_count": 5}}]},
            [
                "relations[0].from.min_count: must be <= 9007199254740991",
                "relations[0].from.min_count: min_count 9007199254740992 is greater than max_count 5",
            ],
        ),
        (
            {"relations": [{"type": "R", "from": {"min_count": 1e21, "max_count": 5}}]},
            [
                "relations[0].from.min_count: must be <= 9007199254740991",
                "relations[0].from.min_count: min_count 1e+21 is greater than max_count 5",
            ],
        ),
        (
            {"relations": [{"type": "R", "from": {"min_count": 10**20 + 16384, "max_count": 5}}]},
            [
                "relations[0].from.min_count: must be <= 9007199254740991",
                "relations[0].from.min_count: min_count 100000000000000020000 is greater than max_count 5",
            ],
        ),
    ],
)
def test_unsafe_counts_also_report_the_first_consistency_problem(spec, lines):
    expected = "invalid schema:" + "".join(f"\n  {line}" for line in lines)
    with pytest.raises(ValidationError) as err:
        as_schema(spec)
    assert str(err.value) == expected
    with pytest.raises(ValidationError) as direct:
        Schema(**spec)
    assert str(direct.value) == expected


def test_a_count_beyond_float_range_renders_in_full_and_stays_a_validation_error():
    huge = 10**400
    spec = {"relations": [{"type": "R", "from": {"min_count": huge, "max_count": 5}}]}
    expected = (
        "invalid schema:"
        "\n  relations[0].from.min_count: must be <= 9007199254740991"
        f"\n  relations[0].from.min_count: min_count {huge} is greater than max_count 5"
    )
    with pytest.raises(ValidationError) as err:
        as_schema(spec)
    assert str(err.value) == expected
    with pytest.raises(ValidationError) as direct:
        Schema(**spec)
    assert str(direct.value) == expected


def test_an_alias_may_repeat_its_own_type_name():
    schema = as_schema(
        {
            "entities": [
                {"name": "Person", "aliases": ["person", "Human", "human"]},
                {"name": "Company", "aliases": ["org"]},
            ],
        }
    )
    assert [e.aliases for e in schema.entities] == [["person", "Human", "human"], ["org"]]
    relation = as_schema({"relations": [{"type": "WORKS_AT", "aliases": ["works at", "works-at"]}]})
    assert relation.relations[0].aliases == ["works at", "works-at"]


def test_a_parent_is_stored_as_the_schema_type_name():
    def parents(spec):
        return [entity.parent for entity in as_schema(spec).entities]

    person = {"entities": [{"name": "Person"}, {"name": "Manager", "parent": "person"}]}
    human = {"entities": [{"name": "Person", "aliases": ["Human"]}, {"name": "Manager", "parent": "human"}]}
    shouted = {"entities": [{"name": "Person", "aliases": ["Human"]}, {"name": "Manager", "parent": "HUMAN"}]}
    exact = {"entities": [{"name": "Person"}, {"name": "Manager", "parent": "Person"}]}
    exact_alias = {"entities": [{"name": "Person", "aliases": ["Human"]}, {"name": "Manager", "parent": "Human"}]}
    assert (
        parents(person)
        == parents(human)
        == parents(shouted)
        == parents(exact)
        == parents(exact_alias)
        == [
            None,
            "Person",
        ]
    )
    with pytest.raises(ValidationError, match="entities\\[1\\].parent: unknown type 'X'"):
        as_schema({"entities": [{"name": "Person"}, {"name": "Manager", "parent": "X"}]})
    with pytest.raises(ValidationError, match="entities\\[0\\].parent: parent cycle 'A' -> 'B' -> 'A'"):
        as_schema({"entities": [{"name": "A", "parent": "b"}, {"name": "B", "parent": "a"}]})
    with pytest.raises(ValidationError, match="entities\\[0\\].parent: parent cycle 'A' -> 'A'"):
        as_schema({"entities": [{"name": "A", "parent": "a"}]})
    spec = {
        "entities": [
            {"name": "Person", "properties": [{"name": "age", "type": "integer", "required": True}]},
            {"name": "Manager", "parent": "person"},
        ]
    }
    schema = as_schema(spec)
    assert schema.to_ossie()["concepts"][1]["extends"] == ["Person"]
    facts = Extraction.model_validate({"entities": [{"type": "Manager", "name": "M"}]})
    assert [w.message for w in validate_against_schema(facts, schema)] == [
        "entity manager:m is missing required property 'age'"
    ]


def test_models_built_directly_raise_the_sdk_validation_error():
    with pytest.raises(ValidationError) as err:
        Extraction(entities=[{"type": "Person"}])
    assert str(err.value) == "invalid facts: entities[0].name: field required"
    assert Schema(entities=[{"name": "Person"}, {"name": "Manager", "parent": "Person"}]).entities[1].parent == "Person"


def test_settings_load_schema_from_file_or_object(tmp_path, monkeypatch):
    monkeypatch.setenv("SELFGRAPH_SCHEMA", json_file(tmp_path, "schema.json", SPEC))
    monkeypatch.setenv("SELFGRAPH_SCHEMA_MODE", "strict")
    g = build_graph(settings_from_env(**vars(store_settings())))
    assert g.schema == Schema.model_validate(SPEC)
    with pytest.raises(ValidationError):
        run(g.insert.facts({"entities": [{"type": "Robot", "name": "R2"}]}))
    run(g.close())
    other = build_graph(store_settings(schema=SPEC))
    assert other.schema == Schema.model_validate(SPEC)
    run(other.close())
    with pytest.raises(ValidationError, match="cannot read"):
        build_graph(store_settings(schema=str(tmp_path / "missing.json")))


def test_mcp_get_schema_tool():
    with mcp_session(schema=SPEC):
        assert run(srv.get_schema())["relations"][0]["from"]["types"] == ["Person"]
    with mcp_session():
        assert run(srv.get_schema()) is None


WRITE_SPEC = {
    "entities": [
        {"name": "Person", "properties": [{"name": "age", "type": "integer", "required": True}]},
        {"name": "Manager", "parent": "Person"},
        {"name": "Company"},
    ],
    "relations": [
        {
            "type": "WORKS_AT",
            "aliases": ["employed by"],
            "from": {"types": ["Person"], "max_count": 1},
            "to": {"types": ["Company"]},
            "properties": [{"name": "since", "type": "integer"}],
        }
    ],
}
MIN_SPEC = {
    "entities": [{"name": "Person"}, {"name": "Company"}],
    "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "min_count": 2}, "to": {"types": ["Company"]}}],
}
AGED_P = PERSON_P


@pytest.mark.parametrize(
    ("spec", "facts", "expected"),
    [
        (
            MIN_SPEC,
            _o(_e("person:p", "Person"), COMPANY_C, rels=[("person:p", "WORKS_AT", "company:c")]),
            ["person:p has 1 WORKS_AT (from) in this insert, below min 2"],
        ),
        (WRITE_SPEC, _o(_e("manager:m", "Manager")), ["entity manager:m is missing required property 'age'"]),
        (
            WRITE_SPEC,
            _o(
                AGED_P,
                _e("company:a", "Company"),
                _e("company:b", "Company"),
                rels=[("person:p", "WORKS_AT", "company:a"), ("person:p", "employed by", "company:b")],
            ),
            ["person:p has 2 WORKS_AT (from) in this insert, above max 1"],
        ),
        (
            WRITE_SPEC,
            _o(AGED_P, _e("tool:t", "Tool"), rels=[("person:p", "WORKS_AT", "tool:t")]),
            [
                "entity tool:t has unknown type 'Tool'",
                "relation person:p -WORKS_AT-> tool:t to entity tool:t is not one of ['Company']",
            ],
        ),
        (
            SPEC,
            {"entities": [_e("thing:x", "Alien"), {"type": "Alien", "name": "Z"}, {"type": "Person", "name": "A"}]},
            [
                "entity thing:x has unknown type 'Alien'",
                "entity alien:z has unknown type 'Alien'",
                "entity person:a is missing required property 'age'",
            ],
        ),
    ],
    ids=["below-min", "inherited-required", "alias-cardinality", "undeclared-endpoint", "given-or-canonical-ids"],
)
def test_validation_messages(spec, facts, expected):
    assert [w.message for w in warnings(spec, facts)] == expected


RULES_SPEC = {
    "entities": [
        {
            "name": "Item",
            "properties": [
                {"name": "status", "enum": ["open", "it's done"]},
                {"name": "qty", "type": "integer", "minimum": 1.0, "maximum": 10},
                {"name": "ratio", "type": "float", "minimum": -0.5, "maximum": 1e-7},
                {"name": "sku", "pattern": r"[A-Z]{2,3}-\d+"},
            ],
        },
        {"name": "Part", "parent": "Item", "properties": [{"name": "qty", "type": "integer", "maximum": 5}]},
    ],
    "relations": [{"type": "HOLDS", "properties": [{"name": "since", "type": "integer", "minimum": 1900}]}],
}


def test_property_rules_check_values_and_reach_subtypes():
    def check(etype, **properties):
        return [
            (w.code, w.message.partition(" property ")[2])
            for w in warnings(RULES_SPEC, {"entities": [{"type": etype, "name": "X", "properties": properties}]})
        ]

    broken = "property_rule_violation"
    assert check("Item", status="it's done", qty=10, ratio=0, sku="AB-12") == []
    assert check("Item", status=None, qty=None, ratio=None, sku=None) == []
    assert check("Item", status="shut", qty=0, ratio=0.1, sku="AB-12\n") == [
        (broken, """'status' should be one of ['open', "it's done"]"""),
        (broken, "'qty' should be >= 1"),
        (broken, "'ratio' should be <= 1e-07"),
        (broken, r"'sku' should be text matching '[A-Z]{2,3}-\\d+'"),
    ]
    assert check("Item", qty="0", status=1) == [
        ("property_type_mismatch", "'status' should be string"),
        ("property_type_mismatch", "'qty' should be integer"),
    ]
    assert check("Part", qty=6) == [(broken, "'qty' should be <= 5")]
    assert [text for _, text in check("Part", qty=0)] == ["'qty' should be >= 1"]


@pytest.mark.parametrize(
    ("pattern", "good", "bad"),
    [
        (".", ["a", "\n", "\r", "\u2028", "💥"], ["", "ab"]),
        (r"\d+", ["0", "123"], ["", "٣", "1a", "1\n"]),
        ("[^a-c]{2}", ["dé", "💥💥"], ["da", "d"]),
        (r"[^@]+@[^@]+\.\w{2,}", ["a@b.co"], ["a@b", "a@@b.co"]),
        (".*.*.*.*.*.*!", ["a!"], ["a" * 5000]),
        (".*" * 100, ["", "a" * 10_000], ["a" * 10_001]),
    ],
)
def test_patterns_match_the_whole_value(pattern, good, bad):
    spec = {"entities": [{"name": "T", "properties": [{"name": "p", "pattern": pattern}]}]}

    def ok(value):
        return not codes(spec, {"entities": [{"type": "T", "name": "x", "properties": {"p": value}}]})

    assert [v for v in good if not ok(v)] == []
    assert [v for v in bad if ok(v)] == []


@pytest.mark.parametrize(
    ("prop", "message"),
    [
        ({"enum": []}, ".enum: must list at least one value"),
        ({"type": "integer", "enum": ["1"]}, ".enum: needs a property of type 'string', got 'integer'"),
        ({"minimum": 1}, ".minimum: needs a property of type 'integer' or 'float', got 'string'"),
        ({"type": "json", "pattern": "a"}, ".pattern: needs a property of type 'string', got 'json'"),
        ({"type": "integer", "minimum": 2, "maximum": 1.5}, ": minimum 2 is greater than maximum 1.5"),
        ({"type": "float", "maximum": 1e300}, ".maximum: must be <= 9007199254740991"),
        ({"type": "float", "minimum": -(2**53)}, ".minimum: must be >= -9007199254740991"),
        ({"type": "float", "minimum": True}, ".minimum: expected number"),
        ({"pattern": "^a$"}, ".pattern: unsupported pattern '^a$'; it matches the whole value"),
        ({"pattern": "[z-a]"}, ".pattern: unsupported pattern '[z-a]'; it matches the whole value"),
        ({"type": "float", "minimum": float("nan")}, ".minimum: expected number"),
        ({"pattern": "a" * 101}, f".pattern: unsupported pattern '{'a' * 101}'; it matches the whole value"),
    ],
)
def test_property_rules_that_cannot_apply_are_rejected(prop, message):
    with pytest.raises(ValidationError) as err:
        as_schema({"entities": [{"name": "T", "properties": [{"name": "p", **prop}]}]})
    assert str(err.value).startswith(f"invalid schema: entities[0].properties[0]{message}")


def test_a_subtype_rule_must_fit_the_inherited_one():
    child = {"name": "Part", "parent": "Item", "properties": [{"name": "qty", "type": "integer", "minimum": 11}]}
    with pytest.raises(ValidationError, match=r"entities\[1\].properties\[0\]: minimum 11 is greater than maximum 10"):
        as_schema({"entities": [RULES_SPEC["entities"][0], child]})


def test_strict_mode_stores_nothing_that_breaks_a_property_rule():
    graph = fresh_graph("rules", schema=RULES_SPEC, schema_mode="strict")

    async def go():
        with pytest.raises(ValidationError, match="'qty' should be <= 10") as err:
            await graph.entities.create("Bolt", "Item", properties={"qty": 11})
        assert err.value.code == "schema_violation"
        assert await graph.entities.get("item:bolt") is None
        await graph.entities.create("Bolt", "Item", properties={"qty": 10})
        with pytest.raises(ValidationError, match="'since' should be >= 1900"):
            await graph.relations.create("item:bolt", "HOLDS", "item:bolt", properties={"since": 1899})

    run(go())
    assert new_graph(store=graph.store, namespace=graph.namespace).schema == Schema.model_validate(RULES_SPEC)


def test_the_extraction_prompt_lists_relation_property_rules():
    assert (
        "- HOLDS (any -> any). properties: since (integer, >= 1900)\nOnly extract"
        in render_schema_catalog(Schema.model_validate(RULES_SPEC))[1]
    )


def test_datetime_properties_must_be_iso_8601():
    spec = {"entities": [{"name": "Event", "properties": [{"name": "at", "type": "datetime"}]}]}

    def check(value):
        return codes(spec, {"entities": [{"type": "Event", "name": "E", "properties": {"at": value}}]})

    good = ("2024-01-02", "2024-01-02T03:04:05Z", "2024-01-02T03:04:05+05:30", "2024", "2024-03")
    assert [check(v) for v in good] == [[]] * 5
    assert [check(v) for v in ("yesterday", "", "2024-13-01", 5)] == [["property_type_mismatch"]] * 4


def schema_graph(mode):
    return fresh_graph(f"schema-{mode}", schema=WRITE_SPEC, schema_mode=mode)


def test_strict_rejects_writes_before_touching_the_graph():
    g = schema_graph("strict")
    with pytest.raises(ValidationError, match=r"^entity robot:r2 has unknown type 'Robot'$"):
        run(g.entities.create("R2", "Robot"))
    assert run(g.entities.get("robot:r2")) is None
    with pytest.raises(ValidationError, match=r"^entity person:jane is missing required property 'age'$"):
        run(g.entities.create("Jane", "Person"))
    with pytest.raises(ValidationError, match="property 'age' should be integer"):
        run(g.entities.create("Jane", "Person", properties={"age": "old"}))
    jane = run(g.entities.create("Jane", "Person", properties={"age": 30}))
    with pytest.raises(ValidationError, match=r"^entity person:jane is missing required property 'age'$"):
        run(g.entities.update(jane.id, remove_properties=["age"]))
    with pytest.raises(ValidationError, match="missing required property 'age'"):
        run(g.entities.create("Jane", "Person"))
    assert run(g.entities.get(jane.id)).properties == {"age": 30}

    run(g.entities.create("Acme", "Company"))
    run(g.insert.facts({"entities": [{"id": "tool:t", "type": "Tool", "name": "T"}]}, schema_mode="off"))
    with pytest.raises(ValidationError, match="from entity company:acme is not one of \\['Person'\\]"):
        run(g.relations.create("company:acme", "WORKS_AT", "person:jane"))
    with pytest.raises(ValidationError, match="to entity tool:t is not one of \\['Company'\\]"):
        run(g.relations.create("person:jane", "WORKS_AT", "tool:t"))
    with pytest.raises(ValidationError, match="has unknown type 'LIKES'"):
        run(g.relations.create("person:jane", "LIKES", "company:acme"))
    assert run(g.relations.list()).items == []
    rel = run(g.relations.create("person:jane", "employed by", "company:acme", properties={"since": 2020}))
    with pytest.raises(ValidationError, match=f"^relation {rel.id} property 'since' should be integer$"):
        run(g.relations.update(rel.id, set_properties={"since": "2020"}))
    with pytest.raises(ValidationError, match=f"^relation {rel.id} property 'since' should be integer$"):
        run(g.relations.create("person:jane", "WORKS_AT", "company:acme", id=rel.id, properties={"since": "x"}))
    assert [r.revision for r in run(g.relations.versions(rel.id))] == [1]


CLOSED_SPEC = {
    "entities": [
        {"name": "Person", "closed": True, "properties": [{"name": "age", "type": "integer"}]},
        {"name": "Manager", "parent": "Person", "properties": [{"name": "team"}]},
        {"name": "Note"},
    ],
    "relations": [{"type": "WORKS_AT", "closed": True}],
}


def test_closed_types_report_undeclared_properties_and_unknown_types_name_the_closest():
    g = fresh_graph("schema-closed", schema=CLOSED_SPEC)
    result = run(
        g.insert.facts(
            {
                "entities": [
                    {"type": "Person", "name": "Ann", "properties": {"agee": 41}},
                    {"type": "Manager", "name": "Bo", "properties": {"age": 5, "team": "x", "boss": "y"}},
                    {"type": "Note", "name": "N", "properties": {"any": 1}},
                    {"type": "Persons", "name": "Cy"},
                ],
                "relations": [
                    {
                        "from_entity": "person:ann",
                        "type": "WORKS_AT",
                        "to_entity": "note:n",
                        "properties": {"since": 1},
                    },
                    {"from_entity": "person:ann", "type": "WORKS_ATT", "to_entity": "note:n"},
                ],
            }
        )
    )
    assert [w.message for w in result.warnings] == [
        "entity person:ann property 'agee' is not declared",
        "entity manager:bo property 'boss' is not declared",
        "entity persons:cy has unknown type 'Persons'; did you mean 'Person'?",
        "relation person:ann -WORKS_AT-> note:n property 'since' is not declared",
        "relation person:ann -WORKS_ATT-> note:n has unknown type 'WORKS_ATT'; did you mean 'WORKS_AT'?",
    ]


def test_a_strict_schema_violation_lists_each_violation():
    g = fresh_graph("schema-violations", schema=CLOSED_SPEC, schema_mode="strict")
    facts = {
        "entities": [
            {"type": "Robot", "name": "R2"},
            {"type": "Person", "name": "Ann", "properties": {"age": "old", "agee": 41}},
        ]
    }
    with pytest.raises(ValidationError) as exc:
        run(g.insert.facts(facts))
    assert exc.value.code == "schema_violation"
    assert [v.model_dump() for v in exc.value.violations] == [
        {
            "code": "unknown_entity_type",
            "message": "entity robot:r2 has unknown type 'Robot'",
            "item": "robot:r2",
            "property": None,
            "value": "Robot",
        },
        {
            "code": "property_type_mismatch",
            "message": "entity person:ann property 'age' should be integer",
            "item": "person:ann",
            "property": "age",
            "value": "old",
        },
        {
            "code": "undeclared_property",
            "message": "entity person:ann property 'agee' is not declared",
            "item": "person:ann",
            "property": "agee",
            "value": 41,
        },
    ]
    assert exc.value.to_dict()["violations"] == [v.model_dump() for v in exc.value.violations]
    assert "violations" not in ValidationError("bad").to_dict()


def test_a_strict_type_change_and_max_count_conflict_list_their_violation():
    spec = {
        "entities": [{"name": "Person"}, {"name": "Company"}],
        "relations": [{"type": "WORKS_AT", "from": {"max_count": 1}}],
    }
    g = fresh_graph("schema-violation-paths", schema=spec, schema_mode="strict")
    ann = run(g.entities.create("Ann", "Person")).id
    for name in ("Acme", "Globex"):
        run(g.entities.create(name, "Company"))
    run(g.relations.create(ann, "WORKS_AT", "company:acme"))
    globex = ids.relation_id(ann, "WORKS_AT", "company:globex")
    for call, expected in (
        (lambda: g.entities.retype(ann, "Persn"), ("unknown_entity_type", ann, "Persn")),
        (lambda: g.maintenance.rename_type("Person", "Persn"), ("unknown_entity_type", "Person", "Persn")),
        (lambda: g.relations.create(ann, "WORKS_AT", "company:globex"), ("contradiction", globex, 2)),
    ):
        with pytest.raises(ValidationError) as exc:
            run(call())
        assert [(v.code, v.item, v.value) for v in exc.value.violations] == [expected]


def test_an_mcp_strict_failure_lists_its_violations():
    with mcp_session(prefix="mcp-violations", schema=json.dumps(CLOSED_SPEC), schema_mode="strict"):
        facts = {"entities": [{"type": "Person", "name": "Ann", "properties": {"agee": 41}}]}
        result = run(srv.build_server().call_tool("insert_facts", {"facts": facts}))
    message = "entity person:ann property 'agee' is not declared"
    expected = {"code": "undeclared_property", "message": message, "item": "person:ann", "property": "agee"}
    assert result.is_error
    assert result.structured_content["violations"] == [{**expected, "value": 41}]


def test_unknown_types_get_their_hint_quickly_in_a_large_insert(monkeypatch):
    compared = []
    distance = models._edit_distance
    monkeypatch.setattr(models, "_edit_distance", lambda a, b: compared.append(a) or distance(a, b))
    spec = {"entities": [{"name": "Person"}, {"name": "A" * 50}]}
    found = warnings(spec, {"entities": [{"type": "Persons", "name": str(i)} for i in range(50)]})
    assert {w.message.partition("; ")[2] for w in found} == {"did you mean 'Person'?"}
    assert len(compared) == 1


def test_a_schema_is_stored_with_closed_only_where_it_is_set():
    dumped = as_schema(CLOSED_SPEC).model_dump(by_alias=True)
    assert [t.get("closed") for t in (*dumped["entities"], *dumped["relations"])] == [True, None, None, True]
    assert as_schema(dumped) == as_schema(CLOSED_SPEC)


def test_warn_mode_writes_and_logs_each_violation_and_off_mode_is_silent(caplog):
    g = schema_graph("warn")
    run(g.entities.create("Acme", "Company"))
    result = run(
        g.insert.facts(
            {
                "entities": [{"type": "Company", "name": "Beta"}],
                "relations": [{"from_entity": "company:acme", "type": "WORKS_AT", "to_entity": "company:beta"}],
            }
        )
    )
    assert [w.message for w in result.warnings] == [
        "relation company:acme -WORKS_AT-> company:beta from entity company:acme is not one of ['Person']"
    ]
    with caplog.at_level("WARNING", logger="selfgraph"):
        run(g.entities.create("R2", "Robot"))
        run(g.entities.update("robot:r2", properties={"x": 1}))
        run(g.relations.create("robot:r2", "WORKS_AT", "robot:r2"))
        off = schema_graph("off")
        run(off.entities.create("R3", "Robot"))
        run(off.entities.update("robot:r3", type="ROBOT"))
    assert run(g.entities.get("robot:r2")).properties == {"x": 1}
    assert run(off.entities.get("robot:r3")).type == "Robot"
    assert [r.getMessage() for r in caplog.records] == [
        "schema warning [unknown_entity_type]: entity robot:r2 has unknown type 'Robot'",
        "schema warning [endpoint_type_violation]: relation robot:r2 -WORKS_AT-> robot:r2 from entity robot:r2 "
        "is not one of ['Person']",
        "schema warning [endpoint_type_violation]: relation robot:r2 -WORKS_AT-> robot:r2 to entity robot:r2 "
        "is not one of ['Company']",
    ]


def test_an_update_fails_or_warns_only_for_violations_it_introduces(caplog):
    g = fresh_graph("schema-before")
    run(g.entities.create("Jane", "Person", properties={"nick": "J"}))
    run(g.entities.create("Acme", "Company"))
    rel = run(g.relations.create("person:jane", "WORKS_AT", "company:acme", properties={"since": "2020"}))
    strict = new_graph(namespace=g.namespace, schema=WRITE_SPEC, schema_mode="strict")
    renamed = run(strict.entities.update("person:jane", name="Janet", remove_properties=["nick"]))
    assert (renamed.name, renamed.properties) == ("Janet", {})
    assert run(strict.relations.update(rel.id, set_properties={"note": "x"})).revision == 2
    with pytest.raises(ValidationError, match=r"^entity person:jane property 'age' should be integer$"):
        run(strict.entities.update("person:jane", properties={"age": "old"}))
    warn = new_graph(namespace=g.namespace, schema=WRITE_SPEC, schema_mode="warn")
    with caplog.at_level("WARNING", logger="selfgraph"):
        run(warn.entities.update("person:jane", properties={"x": 1}))
        run(warn.entities.update("person:jane", properties={"age": "old"}))
    assert [r.getMessage() for r in caplog.records] == [
        "schema warning [property_type_mismatch]: entity person:jane property 'age' should be integer"
    ]


def test_insert_checks_merged_properties_and_treats_none_as_missing_for_required_specs():
    spec = {
        "entities": [
            {"name": "Person", "properties": [{"name": "age", "type": "integer", "required": True}]},
            {"name": "Company", "properties": [{"name": "note", "type": "string"}]},
        ],
        "relations": [
            {
                "type": "WORKS_AT",
                "from": {"types": ["Person"]},
                "to": {"types": ["Company"]},
                "properties": [{"name": "since", "type": "integer", "required": True}],
            },
            {
                "type": "KNOWS",
                "from": {"types": ["Person"]},
                "to": {"types": ["Person"]},
                "properties": [{"name": "since", "type": "integer", "required": True}],
            },
        ],
    }
    assert [
        w.code for w in warnings(spec, {"entities": [{"type": "Person", "name": "Jane", "properties": {"age": None}}]})
    ] == ["missing_required_property"]
    assert warnings(spec, {"entities": [{"type": "Company", "name": "Acme", "properties": {"note": None}}]}) == []

    strict = fresh_graph("schema-upsert-strict", schema=spec, schema_mode="strict")
    with pytest.raises(ValidationError, match=r"^entity person:ghost is missing required property 'age'$"):
        run(strict.insert.facts({"entities": [{"type": "Person", "name": "Ghost", "properties": {"age": None}}]}))
    assert run(strict.entities.get("person:ghost")) is None

    seeded = run(
        strict.insert.facts(
            {
                "entities": [
                    {"type": "Person", "name": "Jane", "properties": {"city": "NYC"}},
                    {"type": "Person", "name": "Jane", "properties": {"age": 30}},
                    {"type": "Company", "name": "Acme"},
                ],
                "relations": [
                    {
                        "from_entity": "person:jane",
                        "type": "WORKS_AT",
                        "to_entity": "company:acme",
                        "properties": {"since": 2020},
                    }
                ],
            }
        )
    )
    assert [w.code for w in seeded.warnings] == ["rows_folded"]

    extended = run(
        strict.insert.facts(
            {
                "entities": [{"type": "Person", "name": "Jane", "properties": {"city": "SF"}}],
                "relations": [
                    {
                        "from_entity": "person:jane",
                        "type": "WORKS_AT",
                        "to_entity": "company:acme",
                        "properties": {"role": "CTO"},
                    }
                ],
            }
        )
    )
    assert extended.warnings == []
    assert run(strict.entities.get("person:jane")).properties == {"age": 30, "city": "SF"}
    rel = run(strict.relations.list(from_entity="person:jane")).items[0]
    assert rel.properties == {"since": 2020, "role": "CTO"}

    warn = new_graph(namespace=strict.namespace, schema=spec, schema_mode="warn")
    assert (
        run(
            warn.insert.facts(
                {
                    "entities": [{"type": "Person", "name": "Jane"}],
                    "relations": [{"from_entity": "person:jane", "type": "WORKS_AT", "to_entity": "company:acme"}],
                }
            )
        ).warnings
        == []
    )

    with pytest.raises(ValidationError, match=r"^entity person:jane is missing required property 'age'$"):
        run(strict.insert.facts({"entities": [{"type": "Person", "name": "Jane", "properties": {"age": None}}]}))
    with pytest.raises(ValidationError, match="missing required property 'since'"):
        run(
            strict.insert.facts(
                {
                    "relations": [
                        {
                            "from_entity": "person:jane",
                            "type": "WORKS_AT",
                            "to_entity": "company:acme",
                            "properties": {"since": None},
                        }
                    ]
                }
            )
        )
    assert run(strict.entities.get("person:jane")).properties == {"age": 30, "city": "SF"}
    assert run(strict.relations.get(rel.id)).properties == {"since": 2020, "role": "CTO"}

    folded_rel = run(
        strict.insert.facts(
            {
                "entities": [{"type": "Person", "name": "Jane Doe", "aliases": ["Janie"], "properties": {"age": 35}}],
                "relations": [
                    {
                        "from_entity": "person:jane",
                        "type": "KNOWS",
                        "to_entity": "person:jane-doe",
                        "properties": {"role": "mentor"},
                    },
                    {
                        "from_entity": "person:jane",
                        "type": "KNOWS",
                        "to_entity": "person:jane-doe",
                        "properties": {"since": 2021},
                    },
                ],
            }
        )
    )
    assert [w.code for w in folded_rel.warnings] == ["rows_folded"]
    assert folded_rel.relations[0].properties == {"role": "mentor", "since": 2021}

    resolved_res = run(
        strict.insert.facts(
            {
                "entities": [{"type": "Person", "name": "Janie"}],
                "relations": [
                    {
                        "from_entity": "person:janie",
                        "type": "WORKS_AT",
                        "to_entity": "company:acme",
                        "properties": {"since": 2022},
                    }
                ],
            }
        )
    )
    assert [m.survivor_id for m in resolved_res.merges] == ["person:jane-doe"]
    assert [r.from_entity for r in resolved_res.relations] == ["person:jane-doe"]


def test_strict_mode_needs_a_schema(tmp_path, capsys):
    ns = unique_ns("strict")
    g = new_graph(namespace=ns)
    for call in (
        lambda: new_graph(namespace=ns, schema_mode="strict"),
        lambda: run(g.insert.facts({"entities": []}, schema_mode="strict")),
        lambda: run(g.insert.text("Jane met Bob.", schema_mode="strict")),
    ):
        with pytest.raises(ValidationError, match="^schema_mode 'strict' needs a schema$"):
            call()
    assert kuzu_main(tmp_path, "--schema-mode", "strict", "entity", "list") == 2
    expected = cli_error("schema_required", "schema_mode 'strict' needs a schema", "selfgraph entity list")
    assert capsys.readouterr().err == expected


@pytest.mark.parametrize(
    ("build", "message"),
    [
        (
            lambda: Extraction.model_validate({"entites": []}),
            "unknown key 'entites' in facts; did you mean 'entities'?",
        ),
        (
            lambda: Extraction.model_validate({"entities": [{"type": "Person", "nmae": "Jane"}]}),
            "unknown key 'nmae' in facts.entities[0]; did you mean 'name'? "
            "(valid keys: id, type, name, aliases, external_ids, properties)",
        ),
        (
            lambda: Extraction.model_validate(
                {
                    "relations": [
                        {
                            "from_entity": "a",
                            "type": "X",
                            "to_entity": "b",
                            "evidence": [{"source_id": "s", "qoute": "q"}],
                        }
                    ]
                }
            ),
            "unknown key 'qoute' in facts.relations[0].evidence[0]; did you mean 'quote'?",
        ),
        (lambda: as_schema({"entity_types": []}), "unknown key 'entity_types' in schema; did you mean 'entities'?"),
        (lambda: as_schema({"edges": []}), "unknown key 'edges' in schema; did you mean 'relations'?"),
        (
            lambda: as_schema({"relations": [{"type": "X", "from": {"type": ["A"]}}]}),
            "unknown key 'type' in schema.relations[0].from; did you mean 'types'?",
        ),
        (
            lambda: as_schema({"relations": [{"type": "X", "from": {"types": ["A"]}, "from_": {"types": ["B"]}}]}),
            "invalid schema: relations[0].from_: extra inputs are not permitted",
        ),
        (
            lambda: new_graph(instructions={"entites": "x"}),
            "unknown key 'entites' in instructions; did you mean 'entities'?",
        ),
        (
            lambda: new_graph(prompts={"entities": {"system": "s", "user": "{text}", "versoin": "1"}}),
            "unknown key 'versoin' in prompts.entities; did you mean 'version'?",
        ),
        (lambda: EntityInput(type="T", name="n", zz=1), "unknown key 'zz' in entity"),
        (
            lambda: run(new_graph().insert.text("Jane met Bob.", instructions={"relatoins": "x"})),
            "unknown key 'relatoins' in instructions; did you mean 'relations'?",
        ),
        (
            lambda: as_input(Extraction, {"entities": [{"type": "P", "name": 3}, {"type": "P"}]}, "facts"),
            "invalid facts:\n  entities[0].name: expected string\n  entities[1].name: field required",
        ),
    ],
)
def test_unknown_keys_and_bad_fields_are_rejected_with_location_and_suggestion(build, message):
    with pytest.raises(ValidationError) as exc:
        build()
    got = str(exc.value)
    assert (got if "(valid keys:" in message else got.partition(" (valid keys: ")[0]) == message


def test_suggest_key_needs_distance_two_and_breaks_ties_by_order():
    assert suggest_key("nmae", ["id", "type", "name"]) == "name"
    assert suggest_key("ab", ["ax", "ay"]) == "ax"
    assert suggest_key("x", ["id"]) is None
    assert suggest_key("entity_types", ["name", "version", "entities", "relations"]) == "entities"
    assert suggest_key("relationship_types", ["name", "version", "entities", "relations"]) == "relations"
    assert suggest_key("nodes", ["id", "type"]) is None
    assert suggest_key("properties", ["id", "set_properties", "remove_properties"]) == "set_properties"


def test_schema_aliases_and_case_canonicalize_types_before_ids_are_derived():
    spec = {
        "entities": [{"name": "Person", "aliases": ["Human"]}, {"name": "Company"}],
        "relations": [{"type": "WORKS_AT", "aliases": ["employed by"]}],
    }
    g = fresh_graph("canon", schema=spec)
    res = run(
        g.insert.facts(
            {
                "entities": [{"type": "Human", "name": "Ann"}, {"type": "COMPANY", "name": "Acme"}],
                "relations": [{"from_entity": "human:ann", "type": "employed by", "to_entity": "company:acme"}],
                "decisions": [
                    {
                        "title": "Join",
                        "actor_entity": "human:ann",
                        "steps": [ids.relation_id("human:ann", "EMPLOYED_BY", "company:acme")],
                    }
                ],
            }
        )
    )
    assert [(e.id, e.type) for e in res.entities] == [("person:ann", "Person"), ("company:acme", "Company")]
    assert [(r.id, r.type) for r in res.relations] == [
        (ids.relation_id("person:ann", "WORKS_AT", "company:acme"), "WORKS_AT")
    ]
    assert res.decisions[0].actor_entity == "person:ann"
    assert res.warnings == []
    assert run(g.entities.create("Bea", "person")).id == "person:bea"
    assert run(g.relations.create("person:bea", "works at", "company:acme")).type == "WORKS_AT"

    g = fresh_graph("sch", schema=SPEC)
    res = run(
        g.insert.facts(
            {
                "entities": [{"type": "org", "name": "Acme"}, {"type": "Company", "name": "Globex"}],
                "relations": [
                    {"from_entity": "company:acme", "type": "PARTNERS", "to_entity": "org:globex"},
                    {"from_entity": "org:acme", "type": "SUES", "to_entity": "company:globex"},
                ],
            }
        )
    )
    assert [e.id for e in res.entities] == ["company:acme", "company:globex"]
    assert [(r.from_entity, r.to_entity) for r in res.relations] == [("company:acme", "company:globex")] * 2


@pytest.mark.parametrize("prefix", ["company", "org", "business"])
def test_explicit_entity_ids_accept_all_schema_alias_references(prefix):
    g = fresh_graph(
        "explicit_alias_refs",
        schema={"entities": [{"name": "Company", "aliases": ["org", "business"]}]},
        resolver="exact",
    )
    original = ids.relation_id("business:42", "PARTNERS", "org:42")
    result = run(
        g.insert.facts(
            {
                "entities": [{"id": f"{prefix}:42", "type": "Company", "name": "Acme"}],
                "relations": [{"from_entity": "business:42", "type": "PARTNERS", "to_entity": "org:42"}],
                "preferences": [
                    {
                        "subject_entity": "org:42",
                        "key": "partner",
                        "value_entity": "business:42",
                        "about_entity": "company:42",
                    }
                ],
                "decisions": [
                    {
                        "title": "Partner",
                        "actor_entity": "business:42",
                        "outcome_entity": "org:42",
                        "alternative_entities": ["business:42"],
                        "steps": [original],
                    },
                    {"title": "Weigh", "alternative_entities": ["business:42"]},
                ],
            }
        )
    )
    assert [e.id for e in result.entities] == ["company:42"]
    relation = result.relations[0]
    assert (relation.from_entity, relation.to_entity) == ("company:42", "company:42")
    preference = run(g.preferences.get(result.preferences[0].id))
    assert (preference.subject_entity, preference.value_entity, preference.about_entity) == ("company:42",) * 3
    decision = run(g.decisions.get(result.decisions[0].id))
    assert (decision.actor_entity, decision.outcome_entity) == ("company:42",) * 2
    assert decision.alternative_entities == []
    assert result.decisions[1].alternative_entities == ["company:42"]
    assert [s.relation_id for s in decision.steps] == [relation.id]


def test_alias_prefixed_ids_read_and_link_entities_created_earlier():
    schema = {"entities": [{"name": "Person", "aliases": ["contact"]}, {"name": "Company", "aliases": ["org"]}]}
    g = fresh_graph("alias_ids", schema={**schema, "relations": [{"type": "WORKS_AT"}, {"type": "KNOWS"}]})
    assert run(g.entities.create("Bob", "contact", id="contact:bob")).id == "person:bob"
    run(g.entities.create("Acme", "org", id="org:acme"))
    assert run(g.entities.get("contact:bob")).id == "person:bob"
    rel = run(g.relations.create("contact:bob", "WORKS_AT", "org:acme"))
    assert (rel.from_entity, rel.to_entity) == ("person:bob", "company:acme")
    res = run(g.insert.facts({"relations": [{"from_entity": "org:acme", "type": "KNOWS", "to_entity": "contact:bob"}]}))
    assert [(r.from_entity, r.to_entity) for r in res.relations] == [("company:acme", "person:bob")]


def test_endpoint_types_resolve_like_entity_types_and_are_only_checked_with_entities():
    schema = {
        "entities": [{"name": "Person"}, {"name": "Company", "aliases": ["Org"]}],
        "relations": [{"type": "WORKS_AT", "from": {"types": ["person"]}, "to": {"types": ["Org"]}}],
    }
    facts = Extraction.model_validate(
        {
            "entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}],
            "relations": [{"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}],
        }
    )
    assert validate_against_schema(facts, as_schema(schema)) == []
    swapped = facts.model_copy(
        update={"relations": [facts.relations[0].model_copy(update={"from_entity": "company:acme"})]}
    )
    assert [w.code for w in validate_against_schema(swapped, as_schema(schema))] == ["endpoint_type_violation"]
    parsed = as_schema(
        {
            "entities": [{"name": "Person", "aliases": ["Human"]}, {"name": "Company", "aliases": ["Org"]}],
            "relations": [
                {"type": "WORKS_AT", "from": {"types": ["person"]}, "to": {"types": ["Company", "Org"]}},
                {"type": "KNOWS", "from": {"types": ["Person"]}, "to": {"types": ["Human"]}},
            ],
        }
    )
    assert [(r.from_.types, r.to.types) for r in parsed.relations] == [
        (["Person"], ["Company"]),
        (["Person"], ["Person"]),
    ]
    assert [c["name"] for c in parsed.to_ossie()["concepts"]] == ["Person", "Company"]
    assert parsed.to_ossie()["concepts"][0]["relationships"][1]["roles"] == [{"concept": "Person", "name": "other"}]
    assert parsed.to_neo4j_ontology()["patterns"] == [["Person", "WORKS_AT", "Company"], ["Person", "KNOWS", "Person"]]
    assert as_schema({"relations": [{"type": "R", "to": {"types": ["Anything"]}}]}).entities == []
    with pytest.raises(ValidationError, match="entities\\[2\\].aliases\\[0\\]"):
        as_schema({**schema, "entities": [*schema["entities"], {"name": "Team", "aliases": ["org"]}]})


_INHERIT_SPEC = {
    "entities": [
        {"name": "Person", "properties": [{"name": "age", "type": "integer"}]},
        {"name": "Employee", "parent": "Person", "aliases": ["Staff"]},
        {"name": "Manager", "parent": "Employee"},
        {"name": "Company"},
    ],
    "relations": [
        {"type": "WORKS_AT", "from": {"types": ["Person"]}, "to": {"types": ["Company"]}},
        {"type": "MANAGES", "from": {"types": ["Manager"]}, "to": {"types": ["Employee"]}},
    ],
}


def test_validate_against_schema_case_variant_subtype_inheritance():
    schema = as_schema(_INHERIT_SPEC)
    rel = Extraction.model_validate(
        {"relations": [{"from_entity": "employee:ann", "type": "WORKS_AT", "to_entity": "company:acme"}]}
    )
    for stored_type in ("Employee", "employee", "EMPLOYEE", "Staff", "staff"):
        assert (
            validate_against_schema(
                rel, schema, graph_types={"employee:ann": stored_type, "company:acme": "Company"}, cardinality=False
            )
            == []
        )
    deep = Extraction.model_validate(
        {"relations": [{"from_entity": "manager:m", "type": "WORKS_AT", "to_entity": "company:acme"}]}
    )
    assert (
        validate_against_schema(
            deep, schema, graph_types={"manager:m": "manager", "company:acme": "company"}, cardinality=False
        )
        == []
    )
    for bad_type in ("company", "robot"):
        found = validate_against_schema(
            rel, schema, graph_types={"employee:ann": bad_type, "company:acme": "Company"}, cardinality=False
        )
        assert [w.code for w in found] == ["endpoint_type_violation"]
    upward = Extraction.model_validate(
        {"relations": [{"from_entity": "person:bob", "type": "MANAGES", "to_entity": "employee:ann"}]}
    )
    assert [
        w.code
        for w in validate_against_schema(
            upward, schema, graph_types={"person:bob": "person", "employee:ann": "employee"}, cardinality=False
        )
    ] == ["endpoint_type_violation"]

    direct = Extraction.model_validate(
        {
            "entities": [
                {"id": "employee:ann", "type": "employee", "name": "Ann", "properties": {"age": "old"}},
                {"id": "company:acme", "type": "company", "name": "Acme"},
            ],
            "relations": [{"from_entity": "employee:ann", "type": "WORKS_AT", "to_entity": "company:acme"}],
        }
    )
    assert [w.code for w in validate_against_schema(direct, schema)] == ["property_type_mismatch"]


def test_strict_mode_checks_inheritance_for_stored_case_variant_entities():
    plain = fresh_graph("stored-case-inherit")
    run(plain.entities.create("Ann", "employee"))
    run(plain.entities.create("Pat", "staff"))
    run(plain.entities.create("Bob", "person"))
    run(plain.entities.create("Beta", "company"))
    run(plain.entities.create("Acme", "Company"))
    run(plain.entities.create("R2", "Robot"))

    strict = new_graph(namespace=plain.namespace, schema=_INHERIT_SPEC, schema_mode="strict")
    work_rel = run(strict.relations.create("employee:ann", "WORKS_AT", "company:acme"))
    assert work_rel.type == "WORKS_AT"
    inserted = run(
        strict.insert.facts(
            {"relations": [{"from_entity": "staff:pat", "type": "WORKS_AT", "to_entity": "company:acme"}]}
        )
    )
    assert inserted.warnings == []

    for from_id, rtype, to_id in (
        ("company:beta", "WORKS_AT", "company:acme"),
        ("robot:r2", "WORKS_AT", "company:acme"),
        ("person:bob", "MANAGES", "employee:ann"),
    ):
        with pytest.raises(ValidationError) as err:
            run(strict.relations.create(from_id, rtype, to_id))
        assert err.value.code == "schema_violation"

    with pytest.raises(ValidationError, match="property 'age' should be integer") as err:
        run(strict.entities.update("employee:ann", properties={"age": "old"}))
    assert err.value.code == "schema_violation"

    assert {r.id for r in run(strict.relations.list()).items} == {work_rel.id, *(r.id for r in inserted.relations)}
    assert run(strict.entities.get("employee:ann")).properties == {}
