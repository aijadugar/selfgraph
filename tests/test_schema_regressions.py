import asyncio

import pytest
from helpers import make_store

from selfgraph import Schema, SelfGraph, ValidationError
from selfgraph.errors import HINTS
from selfgraph.ids import entity_id, normalize_rel_type
from selfgraph.terms import _IRREGULAR, stem


def test_306_schema_rejects_empty_normalized_relation_types():
    async def check():
        async with SelfGraph(make_store()) as graph:
            assert (await graph.entities.list()).items == []
            for value in ("!!!", "___", " - / ", "💥"):
                with pytest.raises(ValidationError) as normalized:
                    normalize_rel_type(value)
                with pytest.raises(ValidationError) as schema:
                    Schema(relations=[{"type": value}])
                assert str(schema.value) == str(normalized.value)
                assert schema.value.code == normalized.value.code == "invalid_argument"
                assert schema.value.field == "relations[0].type"
                assert schema.value.hint == HINTS["invalid_argument"]
            assert Schema(relations=[{"type": "works at"}]).relations[0].type == "works at"

    asyncio.run(check())


def test_307_from_tables_rejects_a_non_list_columns_value():
    for value, name in [(5, "number"), (True, "boolean"), (1.5, "number"), ("abc", "string")]:
        with pytest.raises(ValidationError) as exc:
            Schema.from_tables([{"name": "orders", "columns": value}])
        assert (exc.value.code, exc.value.field) == ("invalid_argument", "columns")
        assert str(exc.value) == f"tables[0].columns must be a list of column mappings, got {name}"


def test_1531_from_tables_ignores_type_words_inside_quoted_values():
    types = {
        "enum('created','updated')": "string",
        "set('point','int')": "string",
        "ENUM('it''s a date','x')": "string",
        "enum('created','upda": "string",
        "date default 'json'": "datetime",
        "int unsigned": "integer",
    }
    columns = [{"name": f"c{i}", "type": sql_type} for i, sql_type in enumerate(types)]
    schema = Schema.from_tables([{"name": "orders", "columns": columns}])
    assert [prop.type for prop in schema.entities[0].properties] == list(types.values())


def test_2004_from_tables_names_irregular_plurals_in_the_singular():
    tables = [{"name": name} for name in ("People", "children", "app.indices", "matrices", "orders")]
    assert [e.name for e in Schema.from_tables(tables).entities] == ["Person", "Child", "Index", "Matrix", "Order"]


def test_every_form_of_an_irregular_plural_has_one_stem():
    for plural, singular in _IRREGULAR.items():
        words = [plural, f"{plural}s", singular, f"{singular}s"]
        assert {word: stem(word) for word in words} == dict.fromkeys(words, singular)


def test_1606_from_tables_reads_type_names_as_whole_words():
    types = {
        "update_kind": "string",
        "candidate_state": "string",
        "realm_status": "string",
        "app.lifetime_tier": "string",
        "boolean_like": "string",
        "jsonpath": "string",
        "serialized_form": "string",
        "NUMBER(10,2)": "float",
        "smallmoney": "float",
        "double precision": "float",
        "BINARY_DOUBLE": "float",
        "BIGNUMERIC": "float",
        "float8": "float",
        "bigserial": "integer",
        "pls_integer": "integer",
        "Nullable(Int32)": "integer",
        "timestamp with time zone": "datetime",
        "TIMESTAMP_NTZ(9)": "datetime",
        "timestamptz": "datetime",
        "datetime2(7)": "datetime",
        "datetimeoffset": "datetime",
        "smalldatetime": "datetime",
        "DateTime64(3)": "datetime",
        "jsonb": "json",
        "bool": "boolean",
        "DECFLOAT(16)": "float",
        "SMALLFLOAT": "float",
        "half_float": "float",
        "BFLOAT16": "float",
        "DOUBLE_PRECISION": "float",
        "DECIMALV3(9,2)": "float",
        "SMALLDECIMAL": "float",
        "SIMPLE_INTEGER": "integer",
        "TIMESTAMP_MICROS": "datetime",
        "DATETIMEV2(3)": "datetime",
        "SECONDDATE": "datetime",
        "bool8": "boolean",
    }
    columns = [{"name": f"c{i}", "type": sql_type} for i, sql_type in enumerate(types)]
    schema = Schema.from_tables([{"name": "orders", "columns": columns}])
    assert {sql_type: prop.type for sql_type, prop in zip(types, schema.entities[0].properties, strict=True)} == types


def test_309_from_tables_distinguishes_schema_qualified_names():
    async def check():
        schema = Schema.from_tables(
            [
                {"name": "sales.users", "columns": [{"name": "support_id", "references": "support.users"}]},
                {"name": "support.users", "columns": [{"name": "sales_id", "references": "sales.users"}]},
                {"name": "sales.orders", "columns": [{"name": "user_id", "references": "sales.users"}]},
            ]
        )
        assert [entity.name for entity in schema.entities] == ["SalesUser", "SupportUser", "Order"]
        assert [entity.mappings[0].table for entity in schema.entities] == [
            "sales.users",
            "support.users",
            "sales.orders",
        ]
        assert [(rel.from_.types, rel.to.types) for rel in schema.relations] == [
            (["SalesUser"], ["SupportUser"]),
            (["SupportUser"], ["SalesUser"]),
            (["Order"], ["SalesUser"]),
        ]
        async with SelfGraph(make_store(), schema=schema, schema_mode="strict") as graph:
            result = await graph.insert.facts(
                {
                    "entities": [{"type": entity.name, "name": "Ann"} for entity in schema.entities[:2]],
                    "relations": [
                        {
                            "from_entity": entity_id("SalesUser", "Ann"),
                            "type": "HAS_SUPPORT",
                            "to_entity": entity_id("SupportUser", "Ann"),
                        }
                    ],
                }
            )
            assert not result.warnings
            assert len((await graph.entities.list()).items) == 2
            assert len((await graph.relations.list()).items) == 1

    asyncio.run(check())


def test_656_from_tables_rejects_an_ambiguous_short_reference():
    sales = {"name": "sales.orders"}
    archive = {"name": "archive.orders"}
    items = {"name": "reporting.line_items", "columns": [{"name": "order_id", "references": "orders"}]}
    for tables, matches in [
        ([sales, archive, items], "'sales.orders', 'archive.orders'"),
        ([archive, sales, items], "'archive.orders', 'sales.orders'"),
    ]:
        with pytest.raises(ValidationError) as exc:
            Schema.from_tables(tables)
        assert (exc.value.code, exc.value.field) == ("invalid_argument", None)
        assert str(exc.value) == f"tables[2].columns[0].references: ambiguous table 'orders': matches {matches}"
    qualified = {"name": "reporting.line_items", "columns": [{"name": "order_id", "references": "sales.orders"}]}
    for tables in ([sales, archive, qualified], [archive, sales, qualified]):
        assert Schema.from_tables(tables).relations[0].to.types == ["SalesOrder"]
    assert Schema.from_tables([sales, items]).relations[0].to.types == ["Order"]
    assert Schema.from_tables([{"name": "orders"}, sales, items]).relations[0].to.types == ["Order"]
    assert Schema.from_tables([sales, {"name": "orders"}, items]).relations[0].to.types == ["Order"]
    with pytest.raises(ValidationError) as exc:
        Schema.from_tables([sales, sales, archive, items])
    assert (exc.value.code, exc.value.field) == ("invalid_argument", None)
    assert str(exc.value) == (
        "tables[3].columns[0].references: ambiguous table 'orders': matches 'sales.orders', 'archive.orders'"
    )
    with pytest.raises(ValidationError) as exc:
        Schema.from_tables([{"name": "orders", "columns": [{"name": "customer_id", "references": "customers"}]}])
    assert str(exc.value) == "tables[0].columns[0].references: unknown table 'customers'"


def test_from_tables_leaves_out_a_synonym_of_only_stopwords():
    schema = Schema.from_tables([{"name": n, "columns": [{"name": "id"}]} for n in ("it", "the_orders")])
    assert [(e.name, e.synonyms, e.mappings[0].table) for e in schema.entities] == [
        ("It", [], "it"),
        ("TheOrder", ["the orders", "the order"], "the_orders"),
    ]
