import re
from collections.abc import Mapping
from typing import Literal

from ._ops import _clean_text, _dumps, _require_json_mapping
from .errors import ValidationError
from .ids import content_hash, normalize_rel_type
from .models import JsonValue
from .schema import PropertySpec, Schema, _check_properties, _entity_index, _lineage, _property_specs, as_schema

__all__ = ["generate_schema_types", "check_generated_properties"]

_TYPES = {
    "string": "str",
    "integer": "int",
    "float": "float",
    "boolean": "bool",
    "datetime": "str",
    "json": "str | int | float | bool | list[JsonValue] | dict[str, JsonValue]",
}
_RESERVED = {
    "Entity",
    "Exclude",
    "False",
    "JsonValue",
    "Literal",
    "NewType",
    "None",
    "NotRequired",
    "Promise",
    "PropertySpec",
    "Record",
    "Relation",
    "SelfGraph",
    "True",
    "TypedDict",
}


def check_generated_properties(
    kind: Literal["entity", "relation"],
    ref: str,
    properties: Mapping[str, object] | None,
    specs: list[PropertySpec],
    closed: bool = False,
) -> dict[str, JsonValue]:
    """Validate generated model properties and convert whole numbers declared as integers to int.

    @param kind (str): the record kind.
    @param ref (str): the record ID or type being created.
    @param properties (Mapping[str, object] | None): the properties to validate.
    @param specs (list[PropertySpec]): the generated property declarations.
    @param closed (bool): also reject a property the declarations do not name, as create does.
    @return (dict): the validated properties.
    """
    checked = _require_json_mapping("properties", properties) or {}
    problems = [warning.message for warning in _check_properties(kind, ref, checked, specs)]
    if closed:
        declared = {spec.name for spec in specs}
        problems += [f"{kind} {ref} has undeclared property {key!r}" for key in checked if key not in declared]
    if problems:
        raise ValidationError("; ".join(problems), code="schema_violation")
    return checked


def _symbol(name: str, used: set[str]) -> str:
    """Allocate a Python model name and reserve its property and ID types.

    @param name (str): the declared schema type name; one with no ASCII letter or digit is named by its code points.
    @param used (set[str]): the names already reserved in the generated module.
    @return (str): the generated model name.
    """
    words = re.findall(r"[A-Za-z0-9]+", name)
    base = "".join(word.capitalize() if word.isupper() else word[0].upper() + word[1:] for word in words)
    if not words:
        base = "".join(f"U{ord(char):04X}" for char in name)
    if not words or base[0].isdigit():
        base = f"Type{base}"
    symbol, suffix = base, 2
    while used & {symbol, f"{symbol}Properties", f"{symbol}Id"}:
        symbol = f"{base}{suffix}"
        suffix += 1
    used.update((symbol, f"{symbol}Properties", f"{symbol}Id"))
    return symbol


def _rules(spec: PropertySpec) -> str:
    """Render the value rules a property declares as PropertySpec arguments.

    @param spec (PropertySpec): the property.
    @return (str): each set rule after a comma, or "".
    """
    rules = spec.model_dump(include={"enum", "minimum", "maximum", "pattern"}, exclude_none=True)
    return "".join(f", {name}={value!r}" for name, value in rules.items())


def _end(types: list[str], ids: Mapping[str, str]) -> str:
    """Render the ID type a relation endpoint takes.

    @param types (list[str]): the endpoint's entity types, or [] for any.
    @param ids (Mapping[str, str]): each entity type's generated ID type.
    @return (str): the union of the ID types, or str when any entity fits.
    """
    if not types or any(t not in ids for t in types):
        return "str"
    return " | ".join(dict.fromkeys(ids[t] for t in types))


def _render(
    symbol: str, name: str, kind: Literal["entity", "relation"], specs: list[PropertySpec], ends: tuple[str, str]
) -> str:
    """Render one model and its typed access methods.

    @param symbol (str): the generated model name.
    @param name (str): the stored schema type.
    @param kind (str): the record kind.
    @param specs (list[PropertySpec]): the effective property declarations.
    @param ends (tuple[str, str]): the ID types a relation's endpoints take; unused for an entity.
    @return (str): the Python source for the model.
    """
    props = f"{symbol}Properties"
    fields = []
    for spec in specs:
        annotation = _TYPES[spec.type]
        if not spec.required:
            annotation = f"NotRequired[{annotation} | None]"
        fields.append(f"    {spec.name!r}: {annotation},")
    fields_literal = "{\n" + "\n".join(fields) + "\n}" if fields else "{}"
    declarations = [
        f"    PropertySpec(name={spec.name!r}, type={spec.type!r}, required={spec.required}{_rules(spec)}),"
        for spec in specs
    ]
    property_specs = "[\n" + "\n".join(declarations) + "\n]" if declarations else "[]"
    optional = "" if any(spec.required for spec in specs) else " | None = None"
    entity = kind == "entity"
    resource = "entities" if entity else "relations"
    id_type = f"{symbol}Id" if entity else "str"
    identity = "    name: str" if entity else f"    from_entity: {ends[0]}\n    to_entity: {ends[1]}"
    arguments = "name: str" if entity else f"from_entity: {ends[0]}, to_entity: {ends[1]}"
    create_args = f"name, {name!r}" if entity else f"from_entity, {name!r}, to_entity"
    sides = [
        f"value.{side}" if end == "str" else f"cast({end}, value.{side})"
        for end, side in zip(ends, ("from_entity", "to_entity"), strict=True)
    ]
    read_args = f"{id_type}(value.id), {name!r}, value.name" if entity else f"value.id, {name!r}, {', '.join(sides)}"
    return f"""{props} = TypedDict({props!r}, {fields_literal})
_{symbol}_specs: list[PropertySpec] = {property_specs}


@dataclass
class {symbol}:
    id: {id_type}
    type: Literal[{name!r}]
{identity}
    properties: {props}

    @staticmethod
    async def create(graph: SelfGraph, {arguments}, properties: {props}{optional}) -> "{symbol}":
        checked = check_generated_properties({kind!r}, {name!r}, properties, _{symbol}_specs, closed=True)
        value = await graph.{resource}.create({create_args}, properties=checked)
        return {symbol}({read_args}, cast({props}, value.properties))

    @staticmethod
    async def get(graph: SelfGraph, id: str) -> "{symbol} | None":
        value = await graph.{resource}.get(id)
        if value is None or value.type != {name!r}:
            return None
        checked = check_generated_properties({kind!r}, id, value.properties, _{symbol}_specs)
        return {symbol}({read_args}, cast({props}, checked))"""


def generate_schema_types(schema: Schema | Mapping) -> str:
    """Generate an importable Python module from a declared schema, headed by the version and schema it came from.

    @param schema (Schema | Mapping): the schema or its JSON mapping.
    @return (str): the Python source, with a trailing newline.
    """
    from . import __version__

    parsed = as_schema(schema)
    if parsed is None:
        raise ValidationError("schema codegen needs a schema", code="schema_required", field="schema")
    index = _entity_index(parsed)
    used = _RESERVED.copy()
    symbols = {entity.name: _symbol(entity.name, used) for entity in parsed.entities}
    rel_symbols = [_symbol(relation.type, used) for relation in parsed.relations]
    ids = {name: f"{symbol}Id" for name, symbol in symbols.items()}
    depth = {entity.name: len(list(_lineage(entity, index))) for entity in parsed.entities}
    id_types = [
        f"{ids[e.name]} = NewType({ids[e.name]!r}, {ids[e.parent] if e.parent else 'str'})"
        for e in sorted(parsed.entities, key=lambda e: depth[e.name])
    ]
    models = [
        _render(symbols[e.name], _clean_text(e.name), "entity", _property_specs(e, index), ("str", "str"))
        for e in parsed.entities
    ]
    models.extend(
        _render(
            s, normalize_rel_type(r.type), "relation", r.properties, (_end(r.from_.types, ids), _end(r.to.types, ids))
        )
        for s, r in zip(rel_symbols, parsed.relations, strict=True)
    )
    digest = content_hash(_dumps(parsed.model_dump(mode="json", by_alias=True)).encode())
    header = (
        f"# Generated by selfgraph {__version__} schema codegen from schema {digest}. Do not edit:\n"
        "# `selfgraph schema codegen SCHEMA --check FILE` fails when this file is out of date."
    )
    if not models:
        return f"{header}\n__all__ = []\n"
    imports = (
        f"{header}\n"
        "from dataclasses import dataclass\n"
        "from typing import Literal, NewType, cast\n\n"
        "from typing_extensions import NotRequired, TypedDict\n\n"
        "from selfgraph import PropertySpec, SelfGraph\n"
        "from selfgraph.models import JsonValue\n"
        "from selfgraph.schema_codegen import check_generated_properties"
    )
    return "\n\n\n".join([imports, *(["\n".join(id_types)] if id_types else []), *models]) + "\n"
