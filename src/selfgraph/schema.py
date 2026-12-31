import logging
import math
from collections import Counter
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from functools import cache, partial
from typing import Any, ClassVar, Literal, NamedTuple, TypeVar, cast, get_args

from pydantic import (
    BaseModel,
    Field,
    ModelWrapValidatorHandler,
    SerializerFunctionWrapHandler,
    StrictBool,
    ValidationInfo,
    field_validator,
    model_serializer,
    model_validator,
)
from pydantic import ValidationError as PydanticValidationError
from pydantic_core import InitErrorDetails, PydanticCustomError

from . import _ops
from ._execution import _WRITE_WARNINGS
from ._pattern import matches_pattern, pattern_atoms
from ._serde import L_ENTITY, decode_entity
from ._unicode import casefold
from .errors import ValidationError
from .ids import MAX_SAFE_INTEGER, _canonical_id, entity_id, normalize_rel_type, relation_id, slug
from .models import (
    Entity,
    Extraction,
    InputModel,
    InsertWarning,
    Relation,
    SchemaViolation,
    TopInputModel,
    as_input,
    did_you_mean,
    suggest_key,
)
from .protocols import GraphPrimitives

__all__ = [
    "PropertyType",
    "PropertySpec",
    "TermMapping",
    "Definition",
    "EntityType",
    "RelationEndpoint",
    "RelationType",
    "Schema",
    "SchemaSuggestion",
    "SchemaCounts",
    "EntityTypeCount",
    "RelationTypeCount",
    "SchemaImport",
    "SchemaMode",
    "ContradictionMode",
    "as_schema",
    "require_schema_mode",
    "require_contradiction_mode",
    "require_schema_for_mode",
    "require_schema_not_older",
    "outdated_schema",
    "contradiction_caps",
    "validate_against_schema",
    "enforce_schema",
    "drop_off_schema",
    "log_schema_warnings",
    "render_schema_catalog",
    "suggest_from_graph",
]

PropertyType = Literal["string", "integer", "float", "boolean", "datetime", "json"]
SchemaMode = Literal["off", "warn", "strict"]
ContradictionMode = Literal["off", "warn", "supersede", "llm"]

_log = logging.getLogger(__name__)
_T = TypeVar("_T")


def _non_blank_name(value: str) -> str:
    """Reject a blank schema name, keeping the value unchanged otherwise.

    @param value (str): the entity, relation, or property name to check.
    @return (str): the name unchanged; raises ValueError when it is blank.
    """
    if not value.strip():
        raise ValueError(f"must be a non-empty string, got {value!r}")
    return value


class PropertySpec(InputModel):
    input_label: ClassVar[str] = "property"

    name: str
    type: PropertyType = "string"
    required: StrictBool = False
    description: str | None = None
    enum: list[str] | None = None
    minimum: int | float | None = None
    maximum: int | float | None = None
    pattern: str | None = None

    _non_blank = field_validator("name")(_non_blank_name)

    @field_validator("minimum", "maximum", mode="before")
    @classmethod
    def _finite_bound(cls, value: object) -> object:
        """Accept a finite number, reading a float with no fractional part as an int as JavaScript does.

        @param value (object): the raw bound.
        @return (object): the bound, or None.
        """
        if value is None:
            return value
        whole = isinstance(value, int) and not isinstance(value, bool)
        if not whole and not (isinstance(value, float) and math.isfinite(value)):
            raise ValueError("expected number")
        return int(value) if isinstance(value, float) and value.is_integer() else value

    @model_serializer(mode="wrap")
    def _omit_unset_rules(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        """Serialize the property, leaving out the value rules it does not set.

        @param handler (SerializerFunctionWrapHandler): pydantic's default serializer.
        @return (dict[str, Any]): the serialized property.
        """
        return {k: v for k, v in handler(self).items() if v is not None or k not in _RULE_TYPES}


def _omit_open(self: InputModel, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
    """Serialize an entity or relation type, leaving out closed when it is not set.

    @param self (InputModel): the type.
    @param handler (SerializerFunctionWrapHandler): pydantic's default serializer.
    @return (dict[str, Any]): the serialized type.
    """
    return {k: v for k, v in handler(self).items() if k != "closed" or v}


class TermMapping(InputModel):
    input_label: ClassVar[str] = "mapping"

    source: str | None = None
    table: str | None = None
    column: str | None = None


class Definition(InputModel):
    input_label: ClassVar[str] = "definition"

    name: str
    expression: str
    description: str | None = None
    synonyms: list[str] = Field(default_factory=list)
    certified: StrictBool = False


class EntityType(InputModel):
    input_label: ClassVar[str] = "entity type"

    name: str
    description: str | None = None
    aliases: list[str] = Field(default_factory=list)
    synonyms: list[str] = Field(default_factory=list)
    properties: list[PropertySpec] = Field(default_factory=list)
    parent: str | None = None
    mappings: list[TermMapping] = Field(default_factory=list)
    definitions: list[Definition] = Field(default_factory=list)
    certified: StrictBool = False
    closed: StrictBool = False

    _non_blank = field_validator("name")(_non_blank_name)
    _open = model_serializer(mode="wrap")(_omit_open)


_COUNT_RANGE = "count_range"
_UNBOUNDED_COUNTS = "selfgraph_unbounded_counts"


def _js_count(value: int) -> str:
    """Render a count the way JavaScript renders the same number in a message.

    @param value (int): the count.
    @return (str): the count as JavaScript prints it.
    """
    if abs(value) <= MAX_SAFE_INTEGER:
        return str(value)
    sign = "-" if value < 0 else ""
    try:
        text = repr(float(abs(value)))
    except OverflowError:
        return str(value)
    mantissa, _, exponent = text.partition("e")
    whole, _, fraction = mantissa.partition(".")
    digits = (whole + fraction).rstrip("0")
    point = len(whole) + (int(exponent) if exponent else 0)
    if point <= 21:
        if len(digits) <= point:
            return sign + digits + "0" * (point - len(digits))
        return sign + digits[:point] + "." + digits[point:]
    head, rest = digits[0], digits[1:]
    return f"{sign}{head}{'.' + rest if rest else ''}e+{point - 1}"


class RelationEndpoint(InputModel):
    input_label: ClassVar[str] = "relation endpoint"

    types: list[str] = Field(default_factory=list)
    min_count: int | None = None
    max_count: int | None = None

    @field_validator("min_count", "max_count", mode="before")
    @classmethod
    def _whole_count(cls, value: object, info: ValidationInfo) -> object:
        """Accept a safe integer count, or a float with no fractional part, with the TypeScript error text.

        @param value (object): the raw count.
        @param info (ValidationInfo): the validation context; _UNBOUNDED_COUNTS skips the safe integer range.
        @return (object): the count as an int, or None.
        """
        if value is None:
            return value
        if not isinstance(value, int) or isinstance(value, bool):
            if not isinstance(value, float) or not math.isfinite(value):
                raise ValueError("expected number")
            if not value.is_integer():
                raise ValueError("expected integer")
            value = int(value)
        if (info.context or {}).get(_UNBOUNDED_COUNTS):
            return value
        if value > MAX_SAFE_INTEGER:
            raise PydanticCustomError(_COUNT_RANGE, f"must be <= {MAX_SAFE_INTEGER}")
        if value < -MAX_SAFE_INTEGER:
            raise PydanticCustomError(_COUNT_RANGE, f"must be >= {-MAX_SAFE_INTEGER}")
        return value


class RelationType(InputModel):
    input_label: ClassVar[str] = "relation type"

    type: str
    description: str | None = None
    aliases: list[str] = Field(default_factory=list)
    synonyms: list[str] = Field(default_factory=list)
    certified: StrictBool = False
    from_: RelationEndpoint = Field(default_factory=RelationEndpoint, alias="from")
    to: RelationEndpoint = Field(default_factory=RelationEndpoint)
    properties: list[PropertySpec] = Field(default_factory=list)
    closed: StrictBool = False

    _non_blank = field_validator("type")(_non_blank_name)
    _open = model_serializer(mode="wrap")(_omit_open)


def _consistency_error(path: tuple[str | int, ...], message: str) -> PydanticValidationError:
    """Build a schema consistency error at the offending field.

    @param path (tuple[str | int, ...]): the field's location.
    @param message (str): the problem at that location.
    @return (PydanticValidationError): the located error.
    """
    return PydanticValidationError.from_exception_data(
        "Schema", [InitErrorDetails(type=PydanticCustomError("value_error", message), loc=path, input=None)]
    )


_RULE_TYPES: dict[str, tuple[PropertyType, ...]] = {
    "enum": ("string",),
    "minimum": ("integer", "float"),
    "maximum": ("integer", "float"),
    "pattern": ("string",),
}


def _inherit_rules(spec: PropertySpec, parent: PropertySpec | None) -> PropertySpec:
    """Fill the value rules a property leaves unset with those of the same property on a parent type.

    @param spec (PropertySpec): the property.
    @param parent (PropertySpec | None): the parent type's property of that name, or None.
    @return (PropertySpec): the property with every rule that applies to it.
    """
    if parent is None:
        return spec
    return spec.model_copy(update={f: getattr(parent, f) for f in _RULE_TYPES if getattr(spec, f) is None})


def _check_rules(path: tuple[str | int, ...], spec: PropertySpec, inherited: PropertySpec | None) -> None:
    """Reject a value rule its property's type cannot have, or that no value or no SDK can apply.

    @param path (tuple[str | int, ...]): the property's location.
    @param spec (PropertySpec): the property as declared.
    @param inherited (PropertySpec | None): the parent type's property of that name, or None.
    """
    for field, types in _RULE_TYPES.items():
        value = getattr(spec, field)
        if value is None:
            continue
        if spec.type not in types:
            wanted = " or ".join(repr(t) for t in types)
            raise _consistency_error((*path, field), f"needs a property of type {wanted}, got {spec.type!r}")
        if field == "enum" and not value:
            raise _consistency_error((*path, field), "must list at least one value")
        if field == "pattern" and pattern_atoms(value) is None:
            raise _consistency_error(
                (*path, field),
                f"unsupported pattern {value!r}; it matches the whole value and takes characters, ., \\d, \\w, "
                "[...] classes, and the repeats *, +, ?, {n}, {n,}, and {n,m}, in at most 100 parts",
            )
        if field in ("minimum", "maximum") and abs(value) > MAX_SAFE_INTEGER:
            limit = f"<= {MAX_SAFE_INTEGER}" if value > 0 else f">= {-MAX_SAFE_INTEGER}"
            raise _consistency_error((*path, field), f"must be {limit}")
    spec = _inherit_rules(spec, inherited)
    if spec.minimum is not None and spec.maximum is not None and spec.minimum > spec.maximum:
        raise _consistency_error(path, f"minimum {spec.minimum} is greater than maximum {spec.maximum}")


def _check_property_specs(
    path: tuple[str | int, ...], specs: list[PropertySpec], inherited: list[PropertySpec], parent: str | None
) -> None:
    """Reject a property declared twice, declared with another type than its parent type gives it, or with a bad rule.

    @param path (tuple[str | int, ...]): the type's location.
    @param specs (list[PropertySpec]): the type's own property specs.
    @param inherited (list[PropertySpec]): the parent type's property specs, own and inherited.
    @param parent (str | None): the parent type name, or None.
    """
    given = {spec.name: spec for spec in inherited}
    seen: set[str] = set()
    for j, spec in enumerate(specs):
        if spec.name in seen:
            raise _consistency_error((*path, "properties", j, "name"), f"duplicate property {spec.name!r}")
        seen.add(spec.name)
        expected = given.get(spec.name, spec).type
        if expected != spec.type:
            raise _consistency_error(
                (*path, "properties", j, "type"),
                f"property {spec.name!r} is {expected!r} in parent type {parent!r}, got {spec.type!r}",
            )
        _check_rules((*path, "properties", j), spec, given.get(spec.name))


def _check_terms(types: Sequence[EntityType | RelationType], kind: str) -> None:
    """Reject a blank alias or synonym, a synonym no question word can match, and a mapping with no source or table.

    @param types (Sequence[EntityType | RelationType]): the entity or relation types.
    @param kind (str): their key in the schema, entities or relations.
    """
    from .retrieval import _token_list

    for i, item in enumerate(types):
        lists: list[tuple[tuple[str | int, ...], list[str]]] = [
            ((kind, i, "aliases"), item.aliases),
            ((kind, i, "synonyms"), item.synonyms),
        ]
        for k, definition in enumerate(getattr(item, "definitions", [])):
            lists.append(((kind, i, "definitions", k, "synonyms"), definition.synonyms))
        for path, terms in lists:
            for j, term in enumerate(terms):
                if not term.strip():
                    raise _consistency_error((*path, j), f"must be a non-empty string, got {term!r}")
                if path[-1] == "synonyms" and not _token_list(term):
                    raise _consistency_error(
                        (*path, j), f"has no word other than a stopword, so no question can match it, got {term!r}"
                    )
        for j, mapping in enumerate(getattr(item, "mappings", [])):
            if not mapping.source and not mapping.table:
                raise _consistency_error((kind, i, "mappings", j), "needs a source or a table")


class Schema(TopInputModel):
    input_label: ClassVar[str] = "schema"

    name: str | None = None
    version: str | None = None
    entities: list[EntityType] = Field(default_factory=list)
    relations: list[RelationType] = Field(default_factory=list)

    @model_validator(mode="wrap")
    @classmethod
    def _report_counts_with_consistency(cls, data: object, handler: "ModelWrapValidatorHandler[Schema]") -> "Schema":
        """Report the first consistency problem after counts outside the safe integer range, as TypeScript does.

        @param data (object): the raw schema.
        @param handler ("ModelWrapValidatorHandler[Schema]"): the inner validator.
        @return ("Schema"): the validated schema.
        """
        try:
            return handler(data)
        except PydanticValidationError as exc:
            errors = exc.errors()
            if not isinstance(data, Mapping) or any(e["type"] != _COUNT_RANGE for e in errors):
                raise
            unbounded = {_UNBOUNDED_COUNTS: True}
            schema = cls.model_construct(
                entities=[EntityType.model_validate(e, context=unbounded) for e in data.get("entities") or []],
                relations=[RelationType.model_validate(r, context=unbounded) for r in data.get("relations") or []],
            )
            try:
                schema._check_consistency()
            except PydanticValidationError as problem:
                errors.extend(problem.errors())
            else:
                raise
            details = [
                InitErrorDetails(type=PydanticCustomError(e["type"], str(e["msg"])), loc=e["loc"], input=e["input"])
                for e in errors
            ]
            raise PydanticValidationError.from_exception_data(cls.__name__, details) from exc

    @model_validator(mode="after")
    def _check_consistency(self) -> "Schema":
        """Reject a schema whose types contradict each other, naming the first problem by its path.

        @return (Schema): the schema; raises ValueError on a duplicate name or property, a blank alias or synonym, a
            synonym of only stopwords, a mapping with no source or table, an alias or synonym of another type, an
            unknown or cyclic parent, a property retyped from its parent type, a value rule that cannot apply, an
            endpoint type that is no entity type name or alias, or an impossible endpoint count.
        """
        names: set[str] = set()
        for i, entity in enumerate(self.entities):
            if casefold(entity.name) in names:
                raise _consistency_error(("entities", i, "name"), f"duplicate entity type {entity.name!r}")
            names.add(casefold(entity.name))
        _check_terms(self.entities, "entities")
        _check_terms(self.relations, "relations")
        owners = {casefold(entity.name): i for i, entity in enumerate(self.entities)}
        for i, entity in enumerate(self.entities):
            for j, alias in enumerate(entity.aliases):
                owner = owners.setdefault(casefold(alias), i)
                if owner != i:
                    raise _consistency_error(
                        ("entities", i, "aliases", j),
                        f"{alias!r} is already a name or alias of entity type {self.entities[owner].name!r}",
                    )
        for i, entity in enumerate(self.entities):
            for j, synonym in enumerate(entity.synonyms):
                owner = owners.setdefault(casefold(synonym), i)
                if owner != i:
                    other = self.entities[owner].name
                    raise _consistency_error(
                        ("entities", i, "synonyms", j),
                        f"{synonym!r} is already a name, alias, or synonym of entity type {other!r}",
                    )
        index = _entity_index(self)
        for i, entity in enumerate(self.entities):
            if entity.parent is None:
                continue
            given = entity.parent
            resolved = canonical_entity_type(given, self)
            if resolved not in index:
                raise _consistency_error(("entities", i, "parent"), f"unknown type {given!r}")
            entity.parent = resolved
        for i, entity in enumerate(self.entities):
            if entity.parent is None:
                continue
            chain, seen = [entity.name], {entity.name}
            current: EntityType | None = index[entity.parent]
            while current is not None:
                chain.append(current.name)
                if current.name == entity.name:
                    raise _consistency_error(
                        ("entities", i, "parent"), "parent cycle " + " -> ".join(repr(n) for n in chain)
                    )
                if current.name in seen:
                    break
                seen.add(current.name)
                current = index.get(current.parent) if current.parent is not None else None
        for i, entity in enumerate(self.entities):
            inherited = _property_specs(index[entity.parent], index) if entity.parent is not None else []
            _check_property_specs(("entities", i), entity.properties, inherited, entity.parent)
        for i, relation in enumerate(self.relations):
            _check_property_specs(("relations", i), relation.properties, [], None)
        types: dict[str, int] = {}
        for i, relation in enumerate(self.relations):
            try:
                rtype = normalize_rel_type(relation.type)
            except ValidationError as exc:
                raise ValidationError(str(exc), code=exc.code, field=f"relations[{i}].type") from None
            if rtype in types:
                raise _consistency_error(("relations", i, "type"), f"duplicate relation type {relation.type!r}")
            types[rtype] = i
            for side, end in (("from", relation.from_), ("to", relation.to)):
                if self.entities:
                    resolved_types: list[str] = []
                    for j, name in enumerate(end.types):
                        resolved = canonical_entity_type(name, self)
                        if casefold(resolved) not in names:
                            raise _consistency_error(("relations", i, side, "types", j), f"unknown type {name!r}")
                        if resolved not in resolved_types:
                            resolved_types.append(resolved)
                    end.types = resolved_types
                if end.max_count is not None and end.max_count < 1:
                    raise _consistency_error(("relations", i, side, "max_count"), "must be >= 1")
                if end.min_count is not None and end.min_count < 0:
                    raise _consistency_error(("relations", i, side, "min_count"), "must be >= 0")
                if end.min_count is not None and end.max_count is not None and end.min_count > end.max_count:
                    raise _consistency_error(
                        ("relations", i, side, "min_count"),
                        f"min_count {_js_count(end.min_count)} is greater than max_count {_js_count(end.max_count)}",
                    )
        for i, relation in enumerate(self.relations):
            for j, alias in enumerate(relation.aliases):
                try:
                    key = normalize_rel_type(alias)
                except ValidationError as exc:
                    raise ValidationError(str(exc), code=exc.code, field=f"relations[{i}].aliases[{j}]") from None
                owner = types.setdefault(key, i)
                if owner != i:
                    raise _consistency_error(
                        ("relations", i, "aliases", j),
                        f"{alias!r} is already a name or alias of relation type {self.relations[owner].type!r}",
                    )
        return self

    @classmethod
    def from_tables(cls, tables: Sequence[Mapping[str, Any]], *, name: str | None = None) -> "Schema":
        """Draft a schema from relational table metadata: no rows are read and nothing is certified.

        Each table becomes an entity type named in singular PascalCase, with the table name as a synonym and a
        mapping to the table. A column becomes a property mapped to the nearest SelfGraph type, required when it
        is not nullable. A column that references another table becomes a relation type HAS_<COLUMN> from this
        table's type to the referenced one, with a max_count of 1 on the from side.

        @param tables (Sequence[Mapping[str, Any]]): each table's name, optional description, and columns; a
            column holds a name and optional type, nullable, description, and references (a table name).
        @param name (str | None): the schema name.
        @return (Schema): the draft schema.
        """
        from ._tables import from_tables

        return as_input(cls, from_tables(tables, name), "schema")

    @classmethod
    def from_neo4j_ontology(cls, data: Mapping[str, Any]) -> "Schema":
        """Build a schema from a Neo4j graph schema JSON object, as written by neo4j-graphrag's SchemaBuilder.

        Node types become entity types, relationship types become relation types, patterns become endpoint
        types, and EXISTENCE or KEY constraints mark properties required. Property types map to the nearest
        SelfGraph type, or json with a warning. What SelfGraph does not model (uniqueness, additional_*
        flags, indexes, and any other key) is dropped and listed in one warning on the selfgraph logger.

        @param data (Mapping[str, Any]): node_types, relationship_types, patterns, and constraints.
        @return (Schema): the schema.
        """
        from ._neo4j_schema import from_neo4j

        return as_input(cls, from_neo4j(data), "schema")

    def to_neo4j_ontology(self) -> dict[str, Any]:
        """Render this schema as a Neo4j graph schema JSON object, the format neo4j-graphrag reads.

        Required properties become EXISTENCE constraints and endpoint types become every source and target
        pattern. Fields with no Neo4j counterpart (name, version, parent, cardinality, value rules, json types,
        one-sided endpoints) are listed in one warning on the selfgraph logger.

        @return (dict[str, Any]): node_types, relationship_types, patterns, and constraints.
        """
        from ._neo4j_schema import to_neo4j

        return to_neo4j(self)

    def to_ossie(self) -> dict[str, Any]:
        """Render this schema as an Apache Ossie ontology document; see _export.to_ossie for the mapping.

        @return (dict[str, Any]): the Ossie document.
        """
        from ._export import to_ossie

        return to_ossie(self)

    @classmethod
    def from_ossie(cls, data: Mapping[str, Any]) -> "SchemaImport":
        """Build a schema from an Apache Ossie ontology document (spec 0.3.0.dev0), the inverse of to_ossie.

        Entity types and their first supertype become entity types, relationships to a value type become
        properties, and relationships to an entity type become relation types. It reads the published concepts
        and name keys and the ontology and concept keys that to_ossie writes.

        @param data (Mapping[str, Any]): the parsed Ossie document.
        @return (SchemaImport): the schema, and a warning for each thing it could not keep.
        """
        from ._schema_import import from_ossie

        fields, warnings = from_ossie(data)
        return SchemaImport(cast(Schema, as_input(cls, fields, "schema")), warnings)

    def to_ogs(self) -> dict[str, Any]:
        """Render this schema as an Ontology Graph Specification document (3.1.0); see _ogs.to_ogs for the mapping.

        @return (dict[str, Any]): the OGS document.
        """
        from ._ogs import to_ogs

        return to_ogs(self)

    @classmethod
    def from_ogs(cls, data: Mapping[str, Any]) -> "SchemaImport":
        """Build a schema from an Ontology Graph Specification document (1.x, 2.x, or 3.x), the inverse of to_ogs.

        Nodes become entity types named by their identifying label, and relationships of one type become one
        relation type. A count is kept only when it is no stricter than the document.

        @param data (Mapping[str, Any]): the parsed OGS document.
        @return (SchemaImport): the schema, and a warning for each thing it could not keep.
        """
        from ._ogs import from_ogs

        fields, warnings = from_ogs(data)
        return SchemaImport(cast(Schema, as_input(cls, fields, "schema")), warnings)


class SchemaImport(NamedTuple):
    schema: Schema
    warnings: list[str]


class EntityTypeCount(BaseModel):
    count: int
    properties: dict[str, int]


class RelationTypeCount(BaseModel):
    count: int
    from_types: dict[str, int]
    to_types: dict[str, int]
    properties: dict[str, int]


class SchemaCounts(BaseModel):
    entities: dict[str, EntityTypeCount]
    relations: dict[str, RelationTypeCount]


class SchemaSuggestion(BaseModel):
    draft: Schema
    counts: SchemaCounts


def as_schema(value: "Schema | Mapping | None") -> "Schema | None":
    """Coerce a schema argument: a Schema passes through, a mapping is validated, None stays None.

    @param value (Schema | Mapping | None): the schema argument.
    @return (Schema | None): the schema, or None.
    """
    return as_input(Schema, value, "schema")


def _require_mode(field: str, mode: object, modes: tuple[str, ...]) -> None:
    """Reject a mode name outside its allowed set.

    @param field (str): the option name, for the error.
    @param mode (object): the mode.
    @param modes (tuple[str, ...]): the allowed modes, in the order the error lists them.
    """
    if mode not in modes:
        raise ValidationError(f"{field} must be one of {', '.join(modes)}, got {mode!r}", field=field)


def require_schema_mode(mode: object) -> None:
    """Reject a schema mode other than off, warn, or strict.

    @param mode (object): the schema mode.
    """
    _require_mode("schema_mode", mode, get_args(SchemaMode))


def require_schema_for_mode(mode: object, schema: object) -> None:
    """Reject strict schema mode when no schema is set, since there is nothing to be strict about.

    @param mode (object): the schema mode.
    @param schema (object): the schema, a schema source, or None.
    """
    if mode == "strict" and schema is None:
        raise ValidationError("schema_mode 'strict' needs a schema", code="schema_required")


def _version_parts(version: object) -> list[str] | None:
    """Split a dotted numeric schema version into its parts without leading zeros.

    @param version (object): the version.
    @return (list[str] | None): the parts, or None when the version is not dotted digits.
    """
    if not isinstance(version, str):
        return None
    parts = version.split(".")
    if not all(p.isascii() and p.isdigit() for p in parts):
        return None
    return [p.lstrip("0") or "0" for p in parts]


def _older_version(version: object, than: object) -> bool:
    """Tell whether a dotted numeric version is lower than another, missing parts counting as zero.

    @param version (object): the version to test.
    @param than (object): the version to compare against.
    @return (bool): True when both are dotted digits and the first is lower.
    """
    a, b = _version_parts(version), _version_parts(than)
    if a is None or b is None:
        return False
    for i in range(max(len(a), len(b))):
        x = a[i] if i < len(a) else "0"
        y = b[i] if i < len(b) else "0"
        if x != y:
            return (len(x), x) < (len(y), y)
    return False


def outdated_schema(ns: str, schema: Schema, stored: Mapping | None) -> str | None:
    """Describe a stored schema whose version is higher than the graph's, or return None when it is not.

    @param ns (str): the namespace.
    @param schema (Schema): the graph's schema.
    @param stored (Mapping | None): the stored schema document, or None.
    @return (str | None): the description, or None when the graph's version is not lower.
    """
    newer = None if stored is None else stored.get("version")
    if not _older_version(schema.version, newer):
        return None
    return (
        f"namespace {ns!r} stores schema version {newer!r}, newer than this graph's schema version {schema.version!r}"
    )


def schema_changes(stored: Schema, schema: Schema) -> str:
    """Name what differs between a stored schema and a new one: name, version, types, and their properties.

    @param stored (Schema): the stored schema.
    @param schema (Schema): the new schema.
    @return (str): the differences joined with "; ", or "" when only the order differs.
    """
    parts = [
        f"{key} {old!r} -> {new!r}"
        for key, old, new in (("name", stored.name, schema.name), ("version", stored.version, schema.version))
        if old != new
    ]
    for label, olds, news in (
        ("entity type", {t.name: t for t in stored.entities}, {t.name: t for t in schema.entities}),
        (
            "relation type",
            {normalize_rel_type(t.type): t for t in stored.relations},
            {normalize_rel_type(t.type): t for t in schema.relations},
        ),
    ):
        parts.extend(
            f"{label}s {what} {names!r}"
            for what, names in (
                ("added", [k for k in news if k not in olds]),
                ("removed", [k for k in olds if k not in news]),
            )
            if names
        )
        for key, new_type in news.items():
            old_dump = olds[key].model_dump(by_alias=True) if key in olds else None
            new_dump = new_type.model_dump(by_alias=True)
            if old_dump is None or old_dump == new_dump:
                continue
            old_props = {p["name"]: p for p in old_dump.pop("properties")}
            new_props = {p["name"]: p for p in new_dump.pop("properties")}
            details = [
                f"properties {what} {names!r}"
                for what, names in (
                    ("added", [k for k in new_props if k not in old_props]),
                    ("removed", [k for k in old_props if k not in new_props]),
                    ("changed", [k for k in new_props if k in old_props and new_props[k] != old_props[k]]),
                )
                if names
            ]
            fields = sorted(k for k in new_dump.keys() | old_dump.keys() if new_dump.get(k) != old_dump.get(k))
            if fields:
                details.append(f"fields changed {fields!r}")
            if details:
                parts.append(f"{label} {key!r}: {', '.join(details)}")
    return "; ".join(parts)


def require_schema_not_older(ns: str, schema: Schema, stored: Mapping | None) -> None:
    """Refuse to replace a namespace's stored schema with one of a lower version.

    @param ns (str): the namespace.
    @param schema (Schema): the graph's schema.
    @param stored (Mapping | None): the stored schema document, or None.
    """
    outdated = outdated_schema(ns, schema, stored)
    if outdated is not None:
        raise ValidationError(f"{outdated}; the stored schema was not replaced", code="schema_outdated", field="schema")


def require_contradiction_mode(mode: object) -> None:
    """Reject a contradiction mode other than off, warn, supersede, or llm.

    @param mode (object): the contradiction mode.
    """
    _require_mode("contradiction", mode, get_args(ContradictionMode))


def contradiction_caps(schema: Schema | None) -> dict[str, _ops.RelationCap]:
    """Collect the max_count limits a contradiction check enforces, keyed by normalized relation type and alias.

    @param schema (Schema | None): the active schema.
    @return (dict[str, RelationCap]): each constrained type's canonical type, stored type names, and limits.
    """
    caps: dict[str, _ops.RelationCap] = {}
    for relation in schema.relations if schema is not None else ():
        limits = tuple(
            (side, endpoint.max_count)
            for side, endpoint in (("from", relation.from_), ("to", relation.to))
            if endpoint.max_count is not None
        )
        canonical = normalize_rel_type(relation.type)
        names = tuple(dict.fromkeys([canonical, *(normalize_rel_type(a) for a in relation.aliases)]))
        for name in names:
            if limits:
                caps[name] = _ops.RelationCap(canonical, names, limits)
            else:
                caps.pop(name, None)
    return caps


def _entity_index(schema: Schema) -> dict[str, EntityType]:
    """Map each entity type name and alias to its EntityType.

    @param schema (Schema): the schema.
    @return (dict[str, EntityType]): name and alias to type.
    """
    index: dict[str, EntityType] = {}
    for entity in schema.entities:
        index[entity.name] = entity
        for alias in entity.aliases:
            index[alias] = entity
    return index


def _relation_index(schema: Schema) -> dict[str, RelationType]:
    """Map each normalized relation type and alias to its RelationType.

    @param schema (Schema): the schema.
    @return (dict[str, RelationType]): normalized type and alias to type.
    """
    index: dict[str, RelationType] = {}
    for relation in schema.relations:
        index[normalize_rel_type(relation.type)] = relation
        for alias in relation.aliases:
            index[normalize_rel_type(alias)] = relation
    return index


def canonical_entity_type(etype: str, schema: Schema | None) -> str:
    """Rename an entity type written as a schema type name or alias, in any letter case, to the schema's type name.

    An exact match wins; otherwise the first schema name or alias that matches ignoring case, in schema order.

    @param etype (str): the cleaned entity type.
    @param schema (Schema | None): the active schema.
    @return (str): the schema type name for a name or alias, else the type unchanged.
    """
    if schema is None:
        return etype
    index = _entity_index(schema)
    folded = casefold(etype)
    matched = index.get(etype) or next((t for name, t in index.items() if casefold(name) == folded), None)
    return etype if matched is None else matched.name


def entity_type_spellings(etype: str, schema: Schema | None) -> list[str]:
    """Every type a stored entity can carry and still match a type filter: the type, and its schema and subtype names.

    A stored type matches when it names the same schema type or a subtype of it, through its name or an alias in any
    letter case, or when no schema type claims it and it equals the filter ignoring case.

    @param etype (str): the cleaned entity type.
    @param schema (Schema | None): the active schema.
    @return (list[str]): the type, then each name and alias of its schema type and that type's subtypes.
    """
    if schema is None:
        return [etype]
    key = casefold(canonical_entity_type(etype, schema))
    index = _entity_index(schema)
    return [etype, *(n for n, entity in index.items() if any(casefold(t.name) == key for t in _lineage(entity, index)))]


def canonical_entity_ref(eid: _T, etype: str, schema: Schema | None) -> _T:
    """Rewrite an explicit entity id whose prefix is another name or alias of its own schema type to the canonical id.

    For an entity typed Company or org, where org is an alias of Company, the id org:acme becomes company:acme. A
    prefix that names a different type is left as is, so the id check rejects it.

    @param eid (_T): the explicit entity id as given.
    @param etype (str): the cleaned entity type as given.
    @param schema (Schema | None): the active schema.
    @return (_T): the canonical entity id, or eid canonicalized but otherwise unchanged.
    """
    eid = _canonical_id(eid)
    if schema is None or not isinstance(eid, str) or ":" not in eid:
        return eid
    canonical = canonical_entity_type(etype, schema)
    matched = _entity_index(schema).get(canonical)
    forms = {etype, canonical, *(matched.aliases if matched is not None else ())}
    prefix, name = eid.split(":", 1)
    target = slug(canonical)
    if prefix != target and prefix in {slug(form) for form in forms}:
        return cast(_T, f"{target}:{name}")
    return cast(_T, eid)


def schema_entity_id(eid: _T, schema: Schema | None) -> _T:
    """Rewrite an entity id whose prefix is a schema type alias, and no type's name, to the id writes store.

    @param eid (_T): the entity id as given.
    @param schema (Schema | None): the active schema.
    @return (_T): the canonical entity id under its schema type's name, or eid canonicalized but otherwise unchanged.
    """
    eid = _canonical_id(eid)
    if schema is None or not isinstance(eid, str) or ":" not in eid:
        return eid
    prefix, name = eid.split(":", 1)
    if any(slug(t.name) == prefix for t in schema.entities):
        return eid
    matched = next((t for t in schema.entities if any(slug(a) == prefix for a in t.aliases)), None)
    return cast(_T, eid if matched is None else f"{slug(matched.name)}:{name}")


async def aliased_ids(runner: GraphPrimitives, ns: str, refs: Iterable[Any], schema: Schema | None) -> dict[str, str]:
    """Map each entity id whose prefix is a schema type alias, and that the graph does not hold, to the id writes store.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param refs (Iterable[Any]): the entity references as given.
    @param schema (Schema | None): the active schema.
    @return (dict[str, str]): each such canonical id to its id under the schema type's name.
    """
    moved = {eid: target for eid in map(_canonical_id, refs) if (target := schema_entity_id(eid, schema)) != eid}
    held = await _ops._nodes_by_id(runner, ns, L_ENTITY, list(moved)) if moved else {}
    return {eid: target for eid, target in moved.items() if eid not in held}


async def alias_refs(runner: GraphPrimitives, ns: str, refs: Sequence[Any], schema: Schema | None) -> list[Any]:
    """Rewrite the entity references aliased_ids maps, keeping every other one as given.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param refs (Sequence[Any]): the entity references as given.
    @param schema (Schema | None): the active schema.
    @return (list[Any]): the references, in order.
    """
    moved = await aliased_ids(runner, ns, refs, schema)
    return [moved.get(eid, ref) if isinstance(eid := _canonical_id(ref), str) else ref for ref in refs]


async def canonicalize_stored_types(
    runner: GraphPrimitives, ns: str, facts: Extraction, schema: Schema | None
) -> Extraction:
    """Canonicalize types as canonicalize_types does, reading an aliased reference the graph lacks as its type's id.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param facts (Extraction): the facts.
    @param schema (Schema | None): the active schema.
    @return (Extraction): the facts with canonical types.
    """
    if schema is None:
        return facts
    refs = [
        *(r for rel in facts.relations for r in (rel.from_entity, rel.to_entity)),
        *(r for p in facts.preferences for r in (p.subject_entity, p.value_entity, p.about_entity)),
        *(r for d in facts.decisions for r in (d.actor_entity, d.outcome_entity, *d.alternative_entities)),
    ]
    return canonicalize_types(facts, schema, await aliased_ids(runner, ns, refs, schema))


def canonical_relation_type(rtype: str, schema: Schema | None) -> str:
    """Rename a relation type written as a schema alias to the schema's normalized type.

    @param rtype (str): the relation type.
    @param schema (Schema | None): the active schema.
    @return (str): the normalized schema type for an alias, else the type unchanged.
    """
    given = normalize_rel_type(rtype)
    matched = _relation_index(schema).get(given) if schema is not None else None
    return rtype if matched is None or normalize_rel_type(matched.type) == given else normalize_rel_type(matched.type)


def relation_type_forms(rtype: str, schema: Schema | None) -> frozenset[str]:
    """The normalized stored relation types a type filter matches: its schema type and aliases, else itself.

    @param rtype (str): the relation type.
    @param schema (Schema | None): the active schema.
    @return (frozenset[str]): the normalized types.
    """
    given = normalize_rel_type(rtype)
    index = _relation_index(schema) if schema is not None else {}
    matched = index.get(given)
    return frozenset({given} if matched is None else (form for form, rel in index.items() if rel is matched))


def canonicalize_types(
    facts: Extraction, schema: Schema | None, aliased: Mapping[str, str] | None = None
) -> Extraction:
    """Rename entity and relation types written as schema aliases to the schema names and follow the moved ids.

    @param facts (Extraction): the facts.
    @param schema (Schema | None): the active schema.
    @param aliased (Mapping[str, str] | None): stored references to move too, as aliased_ids maps them.
    @return (Extraction): the facts with canonical types.
    """
    if schema is None:
        return facts
    forms = {t.name: [t.name, *t.aliases] for t in schema.entities}
    moved: dict[str, str] = {}
    entities = []
    for ent in facts.entities:
        etype = _ops._clean_text(ent.type)
        canonical = canonical_entity_type(etype, schema)
        update: dict[str, Any] = {} if canonical == etype else {"type": canonical}
        if ent.id is None:
            name = _ops._clean_text(ent.name)
            target = entity_id(canonical, name)
            own = True
        else:
            target = canonical_entity_ref(ent.id, etype, schema)
            if target != ent.id:
                update["id"] = target
            prefix, _, name = target.partition(":")
            own = prefix == slug(canonical)
        for form in (etype, *forms.get(canonical, ())) if own else ():
            if ":" in form:
                continue
            alt = entity_id(form, name) if ent.id is None else _canonical_id(f"{form}:{name}")
            if alt != target:
                moved.setdefault(alt, target)
        entities.append(ent.model_copy(update=update) if update else ent)
    if moved:
        kept = {ent.id or entity_id(_ops._clean_text(ent.type), _ops._clean_text(ent.name)) for ent in entities}
        moved = {old: new for old, new in moved.items() if old not in kept}

    def m(eid: str | None) -> str | None:
        return moved.get(eid, (aliased or {}).get(eid, eid)) if eid is not None else None

    steps: dict[str, str] = {}
    relations = []
    for rel in facts.relations:
        rtype = canonical_relation_type(rel.type, schema)
        new = rel.model_copy(update={"type": rtype, "from_entity": m(rel.from_entity), "to_entity": m(rel.to_entity)})
        if rel.id is None and (
            rtype != rel.type or (new.from_entity, new.to_entity) != (rel.from_entity, rel.to_entity)
        ):
            steps[relation_id(rel.from_entity, rel.type, rel.to_entity)] = relation_id(
                new.from_entity, rtype, new.to_entity
            )
        relations.append(new)
    preferences = [
        p.model_copy(
            update={
                "subject_entity": m(p.subject_entity),
                "value_entity": m(p.value_entity),
                "about_entity": m(p.about_entity),
            }
        )
        for p in facts.preferences
    ]
    decisions = [
        d.model_copy(
            update={
                "actor_entity": m(d.actor_entity),
                "outcome_entity": m(d.outcome_entity),
                "alternative_entities": [m(a) for a in d.alternative_entities],
                "steps": [steps.get(s, s) for s in d.steps],
            }
        )
        for d in facts.decisions
    ]
    return facts.model_copy(
        update={"entities": entities, "relations": relations, "preferences": preferences, "decisions": decisions}
    )


def _lineage(entity: EntityType, index: dict[str, EntityType]) -> Iterator[EntityType]:
    """Yield an entity type and then each declared ancestor, stopping at a missing parent or a cycle.

    @param entity (EntityType): the starting type.
    @param index (dict[str, EntityType]): the entity type index.
    @return (Iterator[EntityType]): the type, then its parent chain.
    """
    seen: set[str] = set()
    current: EntityType | None = entity
    while current is not None and current.name not in seen:
        yield current
        seen.add(current.name)
        current = index.get(current.parent) if current.parent is not None else None


def _property_specs(entity: EntityType, index: dict[str, EntityType]) -> list[PropertySpec]:
    """Collect an entity type's property specs, its own and its parents', the nearest declaration of each rule winning.

    @param entity (EntityType): the type.
    @param index (dict[str, EntityType]): the entity type index.
    @return (list[PropertySpec]): own specs first, then each ancestor's specs not already declared.
    """
    specs: dict[str, PropertySpec] = {}
    for current in _lineage(entity, index):
        for spec in current.properties:
            own = specs.get(spec.name)
            specs[spec.name] = spec if own is None else _inherit_rules(own, spec)
    return list(specs.values())


def _type_ok(value: object, expected: PropertyType) -> bool:
    """Report whether a JSON property value loosely matches a declared property type.

    @param value (object): the property value.
    @param expected (PropertyType): the declared type.
    @return (bool): true when the value is acceptable.
    """
    if value is None or expected == "json":
        return True
    if expected == "datetime":
        return isinstance(value, str) and _is_iso_time(value)
    if expected == "string":
        return isinstance(value, str)
    if expected == "boolean":
        return isinstance(value, bool)
    if expected == "integer":
        return (isinstance(value, int) and not isinstance(value, bool)) or (
            isinstance(value, float) and value.is_integer() and abs(value) <= MAX_SAFE_INTEGER
        )
    if expected == "float":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    return True


def _is_iso_time(text: str) -> bool:
    """Report whether text is an ISO 8601 date or time in the grammar the time arguments read.

    @param text (str): the text.
    @return (bool): True when it parses.
    """
    try:
        _ops.parse_time(text, "value", relative=False)
    except ValidationError:
        return False
    return True


def _property_rules(spec: PropertySpec) -> list[tuple[str, Callable[[Any], bool]]]:
    """List the value rules a property declares, each as the text a warning and a prompt share and its check.

    @param spec (PropertySpec): the property.
    @return (list[tuple[str, Callable[[Any], bool]]]): each rule's text with a check of a value of the declared type.
    """
    enum, low, high, pattern = spec.enum, spec.minimum, spec.maximum, spec.pattern
    rules: list[tuple[str, Callable[[Any], bool]]] = []
    if enum is not None:
        rules.append((f"one of {enum}", lambda value: value in enum))
    if low is not None:
        rules.append((f">= {low}", lambda value: value >= low))
    if high is not None:
        rules.append((f"<= {high}", lambda value: value <= high))
    if pattern is not None:
        rules.append((f"text matching {pattern!r}", lambda value: matches_pattern(pattern, value)))
    return rules


def _check_properties(
    kind: str, ref: str, properties: Mapping[str, object], specs: list[PropertySpec], closed: bool = False
) -> list[SchemaViolation]:
    """Check an instance's properties against its declared property specs.

    @param kind (str): the object kind for messages.
    @param ref (str): the instance identifier for messages.
    @param properties (Mapping[str, object]): the instance properties.
    @param specs (list[PropertySpec]): the declared specs.
    @param closed (bool): whether a property the specs do not declare is a violation.
    @return (list[SchemaViolation]): the violations.
    """
    warnings: list[SchemaViolation] = []
    for spec in specs:
        if spec.required and properties.get(spec.name) is None:
            warnings.append(
                SchemaViolation(
                    code="missing_required_property",
                    message=f"{kind} {ref} is missing required property {spec.name!r}",
                    item=ref,
                    property=spec.name,
                )
            )
    for spec in specs:
        value = properties.get(spec.name)
        if value is None:
            continue
        if not _type_ok(value, spec.type):
            warnings.append(
                SchemaViolation(
                    code="property_type_mismatch",
                    message=f"{kind} {ref} property {spec.name!r} should be {spec.type}",
                    item=ref,
                    property=spec.name,
                    value=cast(Any, value),
                )
            )
            continue
        warnings.extend(
            SchemaViolation(
                code="property_rule_violation",
                message=f"{kind} {ref} property {spec.name!r} should be {text}",
                item=ref,
                property=spec.name,
                value=cast(Any, value),
            )
            for text, holds in _property_rules(spec)
            if not holds(value)
        )
    declared = {spec.name for spec in specs}
    warnings.extend(
        SchemaViolation(
            code="undeclared_property",
            message=f"{kind} {ref} property {name!r} is not declared",
            item=ref,
            property=name,
            value=cast(Any, value),
        )
        for name, value in properties.items()
        if closed and value is not None and name not in declared
    )
    return warnings


def unknown_type_hint(kind: str, name: str, schema: Schema | None) -> str:
    """The suffix naming the declared entity or relation type closest to an unknown one, or "".

    @param kind (str): "entity" or "relation".
    @param name (str): the unknown type.
    @param schema (Schema | None): the schema.
    @return (str): such as "; did you mean 'Person'?".
    """
    if schema is None:
        return ""
    names = (
        [t.name for t in schema.entities]
        if kind == "entity"
        else [normalize_rel_type(r.type) for r in schema.relations]
    )
    folded = {casefold(n): n for n in names}
    return did_you_mean(folded.get(suggest_key(casefold(name), list(folded)) or ""))


def validate_against_schema(
    facts: Extraction,
    schema: Schema,
    *,
    graph_types: Mapping[str, str] | None = None,
    cardinality: bool = True,
    max_count: bool = True,
) -> list[InsertWarning]:
    """Check facts against a schema and return advisory warnings in a stable order.

    @param facts (Extraction): the facts to check.
    @param schema (Schema): the schema to check against.
    @param graph_types (Mapping[str, str] | None): the stored type of each relation endpoint outside the facts.
    @param cardinality (bool): whether to count relations per endpoint against min_count and max_count.
    @param max_count (bool): whether to report counts above max_count, which a contradiction check reports instead.
    @return (list[InsertWarning]): the warnings, entities first then relations then cardinality.
    """
    found = _violations(facts, schema, graph_types=graph_types, cardinality=cardinality, max_count=max_count)
    return [InsertWarning(code=v.code, message=v.message) for v in found]


def _violations(
    facts: Extraction,
    schema: Schema,
    *,
    graph_types: Mapping[str, str] | None = None,
    cardinality: bool = True,
    max_count: bool = True,
) -> list[SchemaViolation]:
    """Check facts against a schema, as validate_against_schema does, keeping each violation's item and value.

    @param facts (Extraction): the facts to check.
    @param schema (Schema): the schema to check against.
    @param graph_types (Mapping[str, str] | None): the stored type of each relation endpoint outside the facts.
    @param cardinality (bool): whether to count relations per endpoint against min_count and max_count.
    @param max_count (bool): whether to report counts above max_count.
    @return (list[SchemaViolation]): the violations, in the order of validate_against_schema.
    """
    entities = _entity_index(schema)
    relations = _relation_index(schema)
    type_hint = cache(partial(unknown_type_hint, schema=schema))
    warnings: list[SchemaViolation] = []

    type_of_id: dict[str, EntityType] = {}
    raw_type_of_id: dict[str, str] = dict(graph_types or {})
    for eid, etype in raw_type_of_id.items():
        matched = entities.get(canonical_entity_type(etype, schema))
        if matched is not None:
            type_of_id[eid] = matched
    for ent in facts.entities:
        matched = entities.get(canonical_entity_type(ent.type, schema))
        ref = eid = ent.id or entity_id(ent.type, ent.name)
        raw_type_of_id[eid] = ent.type
        if matched is None:
            if entities:
                hint = type_hint("entity", ent.type)
                if canonical_entity_type(ent.name, schema) in entities:
                    hint = f"; its name {ent.name!r} is a schema type, so name and type look swapped"
                message = f"entity {ref} has unknown type {ent.type!r}{hint}"
                warnings.append(SchemaViolation(code="unknown_entity_type", message=message, item=ref, value=ent.type))
        else:
            type_of_id[eid] = matched
            closed = any(t.closed for t in _lineage(matched, entities))
            warnings.extend(
                _check_properties("entity", ref, ent.properties, _property_specs(matched, entities), closed)
            )

    counts: dict[tuple[str, str, str], set[str]] = {}
    for rel in facts.relations:
        rtype = normalize_rel_type(rel.type)
        matched = relations.get(rtype)
        ref = rel.id or f"{rel.from_entity} -{rtype}-> {rel.to_entity}"
        if matched is None:
            if relations:
                message = f"relation {ref} has unknown type {rtype!r}{type_hint('relation', rtype)}"
                warnings.append(SchemaViolation(code="unknown_relation_type", message=message, item=ref, value=rtype))
            continue
        canonical = normalize_rel_type(matched.type)
        rid = rel.id or relation_id(rel.from_entity, canonical, rel.to_entity)
        for side, endpoint, eid in (("from", matched.from_, rel.from_entity), ("to", matched.to, rel.to_entity)):
            allowed = {canonical_entity_type(t, schema) for t in endpoint.types}
            end_type = type_of_id.get(eid)
            if end_type is not None:
                mismatch = not any(t.name in allowed for t in _lineage(end_type, entities))
            else:
                mismatch = eid in raw_type_of_id and canonical_entity_type(raw_type_of_id[eid], schema) not in allowed
            if endpoint.types and mismatch:
                warnings.append(
                    SchemaViolation(
                        code="endpoint_type_violation",
                        message=f"relation {ref} {side} entity {eid} is not one of {endpoint.types}",
                        item=ref,
                        value=eid,
                    )
                )
            counts.setdefault((canonical, side, eid), set()).add(rid)
        warnings.extend(_check_properties("relation", ref, rel.properties, matched.properties, matched.closed))

    for relation in schema.relations if cardinality else ():
        rtype = normalize_rel_type(relation.type)
        for side, endpoint in (("from", relation.from_), ("to", relation.to)):
            if endpoint.min_count is None and endpoint.max_count is None:
                continue
            for (ctype, cside, eid), relation_ids in counts.items():
                if ctype != rtype or cside != side:
                    continue
                n = len(relation_ids)
                low, high = endpoint.min_count, endpoint.max_count
                for bound, limit, broken in (
                    ("below min", low, low is not None and n < low),
                    ("above max", high, max_count and high is not None and n > high),
                ):
                    if broken:
                        warnings.append(
                            SchemaViolation(
                                code="cardinality_violation",
                                message=f"{eid} has {n} {rtype} ({side}) in this insert, {bound} {limit}",
                                item=eid,
                                value=n,
                            )
                        )
    return warnings


def schema_violations(
    entities: Sequence[Entity], relations: Sequence[Relation], schema: Schema
) -> dict[str, list[str]]:
    """Find the stored entities and current relations that break a schema, by the insert warning they would raise.

    @param entities (Sequence[Entity]): every entity; placeholders are left out.
    @param relations (Sequence[Relation]): every current relation.
    @param schema (Schema): the schema.
    @return (dict[str, list[str]]): missing_required_property, property_type_mismatch, property_rule_violation,
        undeclared_property, endpoint_type_violation, and cardinality_violation, each with the entity or relation ids
        that break it; for cardinality, the entities over a max_count.
    """
    index = _entity_index(schema)
    declared = _relation_index(schema)
    found: dict[str, list[str]] = {
        "missing_required_property": [],
        "property_type_mismatch": [],
        "property_rule_violation": [],
        "undeclared_property": [],
        "endpoint_type_violation": [],
        "cardinality_violation": [],
    }
    types: dict[str, str] = {}
    for ent in entities:
        if ent.placeholder:
            continue
        types[ent.id] = canonical_entity_type(ent.type, schema)
        matched = index.get(types[ent.id])
        specs = _property_specs(matched, index) if matched is not None else []
        closed = matched is not None and any(t.closed for t in _lineage(matched, index))
        for code in dict.fromkeys(w.code for w in _check_properties("entity", ent.id, ent.properties, specs, closed)):
            found[code].append(ent.id)
    counts: Counter[tuple[str, str, str]] = Counter()
    limits: dict[tuple[str, str, str], int] = {}
    for rel in relations:
        matched_rel = declared.get(normalize_rel_type(canonical_relation_type(rel.type, schema)))
        if matched_rel is None:
            continue
        broken = False
        for side, endpoint, eid in (
            ("from", matched_rel.from_, rel.from_entity),
            ("to", matched_rel.to, rel.to_entity),
        ):
            if endpoint.types and eid in types:
                end = index.get(types[eid])
                names = {t.name for t in _lineage(end, index)} if end is not None else {types[eid]}
                broken = broken or not names & {canonical_entity_type(t, schema) for t in endpoint.types}
            if endpoint.max_count is not None and eid in types:
                key = (normalize_rel_type(matched_rel.type), side, eid)
                counts[key] += 1
                limits[key] = endpoint.max_count
        if broken:
            found["endpoint_type_violation"].append(rel.id)
        warnings = _check_properties("relation", rel.id, rel.properties, matched_rel.properties, matched_rel.closed)
        for code in dict.fromkeys(w.code for w in warnings):
            found[code].append(rel.id)
    found["cardinality_violation"] = sorted({key[2] for key, n in counts.items() if n > limits[key]})
    return found


async def _merged_facts(runner: GraphPrimitives, ns: str, facts: Extraction, schema: Schema) -> Extraction:
    """Resolve the entity types and entity and relation properties an upsert of facts would store.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param facts (Extraction): the facts being upserted, with canonical types.
    @param schema (Schema): the active schema.
    @return (Extraction): a copy whose entities and relations carry their post-upsert types and properties.
    """
    schema_types = {t.name for t in schema.entities}
    entity_keys = []
    for ent in facts.entities:
        etype = _ops._clean_text(ent.type)
        entity_keys.append((ent.id or entity_id(etype, _ops._clean_text(ent.name)), etype, ent))
    eids = _ops._dedup_list(eid for eid, _, _ in entity_keys)
    entity_state: dict[str, tuple[str, dict[str, Any] | None]] = {}
    for eid, props in (await _ops._nodes_by_id(runner, ns, L_ENTITY, eids)).items():
        stored = decode_entity(props)
        if not stored.placeholder:
            entity_state[eid] = (stored.type, stored.properties)
    for eid, etype, ent in entity_keys:
        prev_type, prev_props = entity_state.get(eid, (etype, None))
        next_type = etype if etype in schema_types else prev_type
        entity_state[eid] = (next_type, _ops._merge_props(prev_props, ent.properties))
    entities = [
        ent.model_copy(update={"type": entity_state[eid][0], "properties": entity_state[eid][1]})
        for eid, _, ent in entity_keys
    ]

    rel_keys = [(rel.id or relation_id(rel.from_entity, rel.type, rel.to_entity), rel) for rel in facts.relations]
    rel_props: dict[str, dict[str, Any]] = {
        rid: _ops._relation_of(edge).properties
        for rid, edge in (await _ops._current_relations(runner, ns, rel_keys)).items()
    }
    for rid, rel in rel_keys:
        rel_props[rid] = _ops._merge_props(rel_props.get(rid), rel.properties)
    relations = [rel.model_copy(update={"properties": rel_props[rid]}) for rid, rel in rel_keys]

    return facts.model_copy(update={"entities": entities, "relations": relations})


async def enforce_schema(
    runner: GraphPrimitives,
    ns: str,
    facts: Extraction,
    schema: Schema | None,
    mode: SchemaMode,
    *,
    cardinality: bool = True,
    max_count: bool = True,
    before: Extraction | None = None,
    upsert: bool = False,
) -> list[InsertWarning]:
    """Check a pending write against the schema, looking up stored endpoint types, and apply the schema mode.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param facts (Extraction): the state about to be written.
    @param schema (Schema | None): the active schema.
    @param mode (SchemaMode): off skips the check, warn returns the warnings, strict raises on any.
    @param cardinality (bool): whether to count relations per endpoint against min_count and max_count.
    @param max_count (bool): whether to report counts above max_count, which a contradiction check reports instead.
    @param before (Extraction | None): the stored state an update replaces, or None for a new write; only the
        warnings the update introduces then count, in both warn and strict mode.
    @param upsert (bool): whether to merge facts onto stored entities and relations before checking.
    @return (list[InsertWarning]): the warnings, empty when off or clean.
    """
    if schema is None or mode == "off":
        return []
    if upsert:
        facts = await _merged_facts(runner, ns, facts, schema)

    async def check(subject: Extraction) -> list[SchemaViolation]:
        return _violations(
            subject,
            schema,
            graph_types=await _stored_types(runner, ns, subject),
            cardinality=cardinality,
            max_count=max_count,
        )

    warnings = await check(facts)
    if before is not None and warnings:
        known = {(w.code, w.message) for w in await check(before)}
        warnings = [w for w in warnings if (w.code, w.message) not in known]
    if mode == "strict" and warnings:
        raise ValidationError("; ".join(w.message for w in warnings), code="schema_violation", violations=warnings)
    return [InsertWarning(code=w.code, message=w.message) for w in warnings]


async def _stored_types(runner: GraphPrimitives, ns: str, facts: Extraction) -> dict[str, str]:
    """Look up the stored type of every relation endpoint the facts do not define.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param facts (Extraction): the pending write.
    @return (dict[str, str]): each stored endpoint's type by entity id.
    """
    local = {ent.id or entity_id(ent.type, ent.name) for ent in facts.entities}
    graph_types: dict[str, str] = {}
    for rel in facts.relations:
        for eid in (rel.from_entity, rel.to_entity):
            if eid not in local and eid not in graph_types:
                stored = await _ops.get_entity(runner, ns, eid)
                if stored is not None:
                    graph_types[eid] = stored.type
    return graph_types


async def drop_off_schema(
    runner: GraphPrimitives, ns: str, facts: Extraction, schema: Schema | None
) -> tuple[Extraction, list[InsertWarning]]:
    """Drop the extracted entities and relations a schema rejects, and whatever references a dropped one.

    Strict mode applies this to extracted data, so one off-schema guess by the extractor does not fail the insert.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param facts (Extraction): the extracted facts, with canonical types.
    @param schema (Schema | None): the active schema.
    @return (tuple[Extraction, list[InsertWarning]]): the kept facts and a "dropped_off_schema" warning per drop.
    """
    if schema is None:
        return facts, []
    merged = await _merged_facts(runner, ns, facts, schema)
    warnings: list[InsertWarning] = []
    dropped: set[str] = set()

    def keep(kind: str, oid: str, reasons: list[str]) -> bool:
        if reasons and oid not in dropped:
            dropped.add(oid)
            message = f"dropped extracted {kind} {oid}: {'; '.join(reasons)}"
            warnings.append(InsertWarning(code="dropped_off_schema", message=message))
        return not reasons

    def lost(refs: Iterable[str | None]) -> list[str]:
        return [f"{ref} was dropped" for ref in dict.fromkeys(refs) if ref in dropped]

    entities = []
    by_id = {}
    for ent, check_ent in zip(facts.entities, merged.entities, strict=True):
        eid = ent.id or entity_id(ent.type, ent.name)
        reasons = [
            w.message for w in validate_against_schema(Extraction(entities=[check_ent]), schema, cardinality=False)
        ]
        if keep("entity", eid, reasons):
            entities.append(ent)
            by_id[eid] = check_ent
    graph_types = await _stored_types(runner, ns, facts)
    relations = []
    for rel, check_rel in zip(facts.relations, merged.relations, strict=True):
        ends = [by_id[e] for e in (rel.from_entity, rel.to_entity) if e in by_id]
        found = validate_against_schema(
            Extraction(entities=ends, relations=[check_rel]), schema, graph_types=graph_types, cardinality=False
        )
        rid = rel.id or relation_id(rel.from_entity, rel.type, rel.to_entity)
        if keep("relation", rid, lost([rel.from_entity, rel.to_entity]) or [w.message for w in found]):
            relations.append(rel)
    preferences = [
        p
        for p in facts.preferences
        if keep("preference", p.id or p.key, lost([p.subject_entity, p.value_entity, p.about_entity]))
    ]
    decisions = [
        d
        for d in facts.decisions
        if keep(
            "decision",
            d.id or d.title,
            lost([d.actor_entity, d.outcome_entity, *d.alternative_entities, *d.steps]),
        )
    ]
    update = {"entities": entities, "relations": relations, "preferences": preferences, "decisions": decisions}
    return facts.model_copy(update=update), warnings


def log_schema_warnings(warnings: list[InsertWarning]) -> None:
    """Log and collect write warnings. @param warnings (list[InsertWarning]): warnings. @return (None): nothing."""
    pending = _WRITE_WARNINGS.get()
    if pending is not None:
        pending.extend(warnings)
    for w in warnings:
        _log.warning("schema warning [%s]: %s", w.code, w.message, extra={"code": w.code})


_RELATION_RULES = (
    "Only extract a relationship that the text itself states; do not guess one because two entities appear near each "
    "other. Read each triple back as `from_entity` type `to_entity`: it must say the same thing as the text, in the "
    "same direction. If no listed type says what the text says, use a short type of your own instead of the nearest "
    "listed one."
)


def render_schema_catalog(schema: Schema) -> tuple[str, str]:
    """Render the entity and relation catalogs as compact guidance blocks for extraction prompts.

    @param schema (Schema): the schema.
    @return (tuple[str, str]): the entity block and relation block, empty when there is nothing to list.
    """
    entity_lines = []
    for entity in schema.entities:
        suffix = f". aliases: {', '.join(entity.aliases)}" if entity.aliases else ""
        desc = entity.description or "no description"
        entity_lines.append(f"- {entity.name}: {desc}{suffix}")
    relation_lines = []
    for relation in schema.relations:
        froms = "/".join(relation.from_.types) or "any"
        tos = "/".join(relation.to.types) or "any"
        ruled = [
            f"{spec.name} ({spec.type}, {', '.join(text for text, _ in rules)})"
            for spec in relation.properties
            if (rules := _property_rules(spec))
        ]
        suffix = f". properties: {'; '.join(ruled)}" if ruled else ""
        relation_lines.append(f"- {normalize_rel_type(relation.type)} ({froms} -> {tos}){suffix}")
    entity_block = ""
    if entity_lines:
        entity_block = "Extract entities using these known types where they fit:\n" + "\n".join(entity_lines)
    relation_block = ""
    if relation_lines:
        relation_block = "\n".join(["Known relationship types:", *relation_lines, _RELATION_RULES])
    return entity_block, relation_block


_WIDER = {frozenset({"integer", "float"}): "float", frozenset({"datetime", "string"}): "string"}


def _value_type(value: object) -> str | None:
    """Name the narrowest property type a stored value checks against.

    @param value (object): the stored property value.
    @return (str | None): the property type, or None for a null value.
    """
    if value is None:
        return None
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, int | float):
        whole = isinstance(value, int) or value.is_integer()
        return "integer" if whole and abs(value) <= MAX_SAFE_INTEGER else "float"
    if isinstance(value, str):
        return "datetime" if len(value) >= 10 and _is_iso_time(value) else "string"
    return "json"


def _suggest_properties(items: list[dict[str, Any]], min_count: int) -> list[dict[str, Any]]:
    """Suggest property specs from the stored properties of one type's items.

    @param items (list[dict[str, Any]]): the properties of every item of the type.
    @param min_count (int): the fewest items that must hold a non-null value for a property to be suggested.
    @return (list[dict[str, Any]]): the specs in name order, each with the widest type its values need, required
        when every item holds a value.
    """
    kinds: dict[str, set[str]] = {}
    held: Counter[str] = Counter()
    for props in items:
        for key, value in props.items():
            kind = _value_type(value)
            if kind is not None:
                kinds.setdefault(key, set()).add(kind)
                held[key] += 1
    return [
        {
            "name": key,
            "type": next(iter(kinds[key])) if len(kinds[key]) == 1 else _WIDER.get(frozenset(kinds[key]), "json"),
            "required": held[key] == len(items),
        }
        for key in sorted(kinds)
        if held[key] >= min_count
    ]


def _held(items: Iterable[Entity | Relation], specs: Iterable[PropertySpec]) -> dict[str, int]:
    """Count the items that hold a non-null value for each suggested property.

    @param items (Iterable[Entity | Relation]): the items of one type.
    @param specs (Iterable[PropertySpec]): the properties suggested for the type.
    @return (dict[str, int]): each property name with its count, in the order given.
    """
    held = Counter(key for item in items for key, value in item.properties.items() if value is not None)
    return {spec.name: held[spec.name] for spec in specs}


def _suggestion_counts(
    draft: Schema, entities: dict[str, list[Entity]], relations: dict[str, list[Relation]], type_of: dict[str, str]
) -> SchemaCounts:
    """Count the stored items behind each type, property, and endpoint type a suggested schema lists.

    @param draft (Schema): the suggested schema.
    @param entities (dict[str, list[Entity]]): the entities of each type by suggested name.
    @param relations (dict[str, list[Relation]]): the current relations of each type.
    @param type_of (dict[str, str]): the suggested type name of each entity id.
    @return (SchemaCounts): the counts, in the order the schema lists them.
    """
    by_type = {normalize_rel_type(rtype): members for rtype, members in relations.items()}
    counted: dict[str, RelationTypeCount] = {}
    for rel in draft.relations:
        members = by_type[normalize_rel_type(rel.type)]
        starts = Counter(type_of.get(r.from_entity) for r in members)
        ends = Counter(type_of.get(r.to_entity) for r in members)
        counted[rel.type] = RelationTypeCount(
            count=len(members),
            from_types={t: starts[t] for t in rel.from_.types},
            to_types={t: ends[t] for t in rel.to.types},
            properties=_held(members, rel.properties),
        )
    return SchemaCounts(
        entities={
            e.name: EntityTypeCount(count=len(entities[e.name]), properties=_held(entities[e.name], e.properties))
            for e in draft.entities
        },
        relations=counted,
    )


def _undeclared(
    schema: Schema, entities: dict[str, dict[str, Any]], relations: dict[str, dict[str, Any]]
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Keep only what a schema does not declare: new types, relation types, endpoint types, and properties.

    @param schema (Schema): the graph schema.
    @param entities (dict[str, dict[str, Any]]): the suggested entity types by schema name.
    @param relations (dict[str, dict[str, Any]]): the suggested relation types by schema type.
    @return (tuple[list[dict[str, Any]], list[dict[str, Any]]]): the entity and relation types left, in name
        order; a declared type keeps only its new properties, and appears bare when a new endpoint names it.
    """
    index = _entity_index(schema)
    declared_relations = _relation_index(schema)
    kept: dict[str, dict[str, Any]] = {}
    for name, ent in entities.items():
        declared = index.get(name)
        known = {s.name for s in _property_specs(declared, index)} if declared is not None else set()
        props = [p for p in ent["properties"] if p["name"] not in known]
        if declared is None or props:
            kept[name] = {"name": name, "properties": props}
    new_relations = []
    for rtype in sorted(relations):
        rel = relations[rtype]
        declared_rel = declared_relations.get(normalize_rel_type(rtype))
        if declared_rel is None:
            new_relations.append(rel)
            continue
        new: dict[str, Any] = {"type": declared_rel.type}
        for side, end in (("from", declared_rel.from_), ("to", declared_rel.to)):
            allowed = {canonical_entity_type(t, schema) for t in end.types}
            new[side] = {
                "types": [
                    t
                    for t in rel[side]["types"]
                    if end.types and (t not in index or not any(x.name in allowed for x in _lineage(index[t], index)))
                ]
            }
        known = {s.name for s in declared_rel.properties}
        new["properties"] = [p for p in rel["properties"] if p["name"] not in known]
        if new["from"]["types"] or new["to"]["types"] or new["properties"]:
            new_relations.append(new)
    for rel in new_relations:
        for t in (*rel["from"]["types"], *rel["to"]["types"]):
            kept.setdefault(t, {"name": t})
    return [kept[k] for k in sorted(kept)], new_relations


def suggest_from_graph(
    entities: list[Entity], relations: list[Relation], schema: Schema | None, *, extend: bool, min_count: int
) -> SchemaSuggestion:
    """Suggest a schema from stored entities and current relations, or with extend only what the schema lacks.

    Entity types that differ only in letter case are one type, named by the spelling most entities use.

    @param entities (list[Entity]): every stored entity; placeholders are left out.
    @param relations (list[Relation]): every current relation.
    @param schema (Schema | None): the graph schema; with extend, stored types are first renamed as it names them.
    @param extend (bool): return only the types, endpoint types, and properties the schema does not declare.
    @param min_count (int): the fewest items a type or property needs to be suggested.
    @return (SchemaSuggestion): the suggested schema, every list in name order, with its counts.
    """
    rename = schema if extend else None
    groups: dict[str, list[tuple[str, Entity]]] = {}
    for ent in entities:
        if not ent.placeholder:
            etype = canonical_entity_type(ent.type, rename)
            groups.setdefault(casefold(etype), []).append((etype, ent))
    type_of: dict[str, str] = {}
    found: dict[str, dict[str, Any]] = {}
    named: dict[str, list[Entity]] = {}
    for members in groups.values():
        if len(members) < min_count:
            continue
        spellings = Counter(etype for etype, _ in members)
        name = min(spellings, key=lambda t: (-spellings[t], t))
        type_of.update((ent.id, name) for _, ent in members)
        named[name] = [ent for _, ent in members]
        found[name] = {"name": name, "properties": _suggest_properties([e.properties for e in named[name]], min_count)}
    by_type: dict[str, list[Relation]] = {}
    for rel in relations:
        by_type.setdefault(canonical_relation_type(rel.type, rename), []).append(rel)
    found_relations = {
        rtype: {
            "type": rtype,
            "from": {"types": sorted({type_of[r.from_entity] for r in members if r.from_entity in type_of})},
            "to": {"types": sorted({type_of[r.to_entity] for r in members if r.to_entity in type_of})},
            "properties": _suggest_properties([r.properties for r in members], min_count),
        }
        for rtype, members in by_type.items()
        if len(members) >= min_count
    }
    if schema is not None and extend:
        ents, rels = _undeclared(schema, found, found_relations)
    else:
        ents, rels = [found[k] for k in sorted(found)], [found_relations[k] for k in sorted(found_relations)]
    draft = cast(Schema, as_input(Schema, {"entities": ents, "relations": rels}, "schema"))
    return SchemaSuggestion(draft=draft, counts=_suggestion_counts(draft, named, by_type, type_of))
