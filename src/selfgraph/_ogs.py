from __future__ import annotations

import logging
import re
from collections.abc import Callable, Mapping
from typing import TYPE_CHECKING, Any, cast

from ._export import _claim
from ._pattern import pattern_atoms
from ._schema_import import _lineage, _lost
from .errors import ValidationError
from .ids import casefold, normalize_rel_type, slug, type_name

if TYPE_CHECKING:
    from .schema import EntityType, RelationType, Schema

_log = logging.getLogger(__name__)
OGS_SCHEMA = "https://neo4j.com/docs/ontology-graph-spec/3.1.0/schema.json"
_URL = re.compile(r"https://neo4j\.com/docs/ontology-graph-spec/[123](?:\.[0-9]+)*(?:/schema\.json)?/?")
_URL_WANTED = f"the schema URL of OGS version 1, 2 or 3, such as {OGS_SCHEMA}"
_KIND = "'EXISTS', 'KEY', 'PROPERTY_TYPE' or 'UNIQUE'"
_EXPORT = {
    "string": "STRING",
    "integer": "INTEGER",
    "float": "FLOAT",
    "boolean": "BOOLEAN",
    "datetime": "ZONED DATETIME",
    "json": "ANY",
}
_IMPORT = {
    "STRING": "string",
    "INTEGER": "integer",
    "INTEGER8": "integer",
    "INTEGER16": "integer",
    "INTEGER32": "integer",
    "FLOAT": "float",
    "FLOAT32": "float",
    "BOOLEAN": "boolean",
    "DATE": "datetime",
    "LOCAL DATETIME": "datetime",
    "ZONED DATETIME": "datetime",
    "UUID": "string",
    "ANY": "json",
}
_COUNTS = ("min_count", "max_count")
_ENDS = ("from", "to")
_NODE = ("label", "labels", "properties", "constraints", "description", "aliases", "reference", "extensions")
_REL = ("type", "from", "to", "properties", "constraints", "description", "aliases", "reference", "extensions")
_PROP = (
    "name",
    "type",
    "description",
    "must_exist",
    "unique",
    "key",
    "pattern",
    "one_of",
    "aliases",
    "reference",
    "dimension",
    "extensions",
)
_TOP = ("schema", "version", "id", "name", "description", "nodes", "relationships", "extensions")
_OK: dict[str, Callable[[Any], bool]] = {
    "an object": lambda value: isinstance(value, Mapping),
    "a list": lambda value: isinstance(value, list | tuple) and not isinstance(value, str),
    "a string": lambda value: isinstance(value, str),
    "a non-empty string": lambda value: isinstance(value, str) and bool(value.strip()),
    "true or false": lambda value: isinstance(value, bool),
    "a whole number of at least 0": lambda value: type(value) in (int, float) and value >= 0 and value % 1 == 0,
}


def _fail(where: str, wanted: str, value: object) -> None:
    """Raise a ValidationError for a value of the wrong kind.

    @param where (str): its location.
    @param wanted (str): what it must be.
    @param value (object): the value.
    @return (None): nothing.
    """
    got = type_name(value) if isinstance(value, Mapping | list | tuple) else repr(value)
    raise ValidationError(f"{where} must be {wanted}, got {got}", field=where)


def _read(value: object, where: str, wanted: str, optional: bool = True) -> Any:
    """Read a value of the given kind, treating None and "" as absent when optional.

    @param value (object): the value.
    @param where (str): its location.
    @param wanted (str): a key of _OK.
    @param optional (bool): whether absence is allowed.
    @return (Any): the value, or None / {} / [] when absent.
    """
    if value is None or value == "":
        if optional:
            return {"an object": {}, "a list": []}.get(wanted)
        _fail(where, wanted, value)
    if not _OK[wanted](value):
        _fail(where, wanted, value)
    if wanted.startswith("a whole"):
        return int(cast(float, value))
    return value


def _names(value: object, where: str, blank: bool = False) -> list[str]:
    """Read an optional list of strings.

    @param value (object): the value.
    @param where (str): its location.
    @param blank (bool): whether an empty string is allowed.
    @return (list[str]): the strings.
    """
    names = []
    for i, item in enumerate(_read(value, where, "a list")):
        at = f"{where}[{i}]"
        if blank:
            if not isinstance(item, str):
                _fail(at, "a string", item)
            names.append(item)
        else:
            names.append(cast(str, _read(item, at, "a non-empty string", False)))
    return names


def _keys(raw: Mapping[str, Any], known: tuple[str, ...], where: str, warnings: list[str]) -> None:
    """Warn about keys and extensions the mapping does not keep.

    @param raw (Mapping[str, Any]): the object.
    @param known (tuple[str, ...]): the keys that are read.
    @param where (str): its location.
    @param warnings (list[str]): the running warnings.
    @return (None): nothing.
    """
    extra = _read(raw.get("extensions"), f"{where}.extensions", "an object")
    lost = [str(key) for key in raw if key not in known]
    lost.extend(str(key) for key, item in extra.items() if item not in (None, {}, []))
    _lost(where, lost, warnings)


def _long(where: str, text: str | None, limit: int) -> None:
    """Log a name or description longer than the OGS limit, without shortening it.

    @param where (str): the field.
    @param text (str | None): the text.
    @param limit (int): the limit in code points.
    @return (None): nothing.
    """
    if text is not None and len(text) > limit:
        _log.warning("ogs export: %s is longer than %s characters", where, limit)


def _end_anchor(pattern: str) -> bool:
    """Report whether a pattern ends with an unescaped dollar sign.

    @param pattern (str): the OGS pattern.
    @return (bool): True when the last character is an end anchor.
    """
    if not pattern.endswith("$"):
        return False
    slashes = 0
    index = len(pattern) - 2
    while index >= 0 and pattern[index] == "\\":
        slashes += 1
        index -= 1
    return slashes % 2 == 0


def _whole_pattern(pattern: str) -> str | None:
    """Turn an OGS search pattern into a whole-value pattern SelfGraph can apply.

    @param pattern (str): the OGS pattern.
    @return (str | None): the whole-value pattern, or None when the subset cannot say the same.
    """
    start = pattern.startswith("^")
    end = _end_anchor(pattern)
    body = pattern[1 if start else 0 : len(pattern) - 1 if end else len(pattern)]
    if not start:
        body = ".*" + body
    if not end:
        body = body + ".*"
    if body and pattern_atoms(body):
        return body
    return None


def _term(kind: str, name: str, spec: EntityType | RelationType, extra: dict[str, Any]) -> dict[str, Any]:
    """Render the description, aliases, and properties of an entity or relation type.

    @param kind (str): the term's kind.
    @param name (str): its name.
    @param spec (EntityType | RelationType): the term.
    @param extra (dict[str, Any]): other fields left out.
    @return (dict[str, Any]): the fields that are set.
    """
    lost = {"synonyms": spec.synonyms, **extra, "certified flag": spec.certified, "closed flag": spec.closed}
    properties: dict[str, Any] = {}
    for prop in spec.properties:
        rules: dict[str, Any] = {}
        if prop.enum:
            rules["one_of"] = list(prop.enum)
        lost[f"{prop.name} pattern"] = bool(prop.enum) and prop.pattern is not None
        if prop.pattern is not None and not prop.enum:
            rules["pattern"] = f"^{prop.pattern}$"
        lost[f"{prop.name} minimum"] = prop.minimum is not None
        lost[f"{prop.name} maximum"] = prop.maximum is not None
        body: dict[str, Any] = {"type": _EXPORT[prop.type]}
        if prop.description:
            body["description"] = prop.description
        if prop.required:
            body["must_exist"] = True
        properties[prop.name] = {**body, **rules}
        _long(f"{prop.name} name", prop.name, 256)
        _long(f"{prop.name} description", prop.description, 8192)
    dropped = [field for field, value in lost.items() if value]
    if dropped:
        _log.warning("ogs export: the %s of %s %s are left out", ", ".join(dropped), kind, name)
    _long(f"{kind} {name}", name, 256)
    _long(f"{kind} {name} description", spec.description, 8192)
    shared = {"description": spec.description, "aliases": list(spec.aliases), "properties": properties}
    return {key: value for key, value in shared.items() if value}


def _implied(parent: str | None, parents: Mapping[str, str | None]) -> list[str]:
    """List the ancestor names of an entity type, nearest first.

    @param parent (str | None): its parent.
    @param parents (Mapping[str, str | None]): each type's parent.
    @return (list[str]): the ancestors.
    """
    implied: list[str] = []
    current = parent
    while current:
        implied.append(current)
        current = parents.get(current)
    return implied


def _write_nodes(schema: Schema) -> dict[str, Any]:
    """Render the entity types as OGS nodes.

    @param schema (Schema): the schema.
    @return (dict[str, Any]): the nodes by name.
    """
    parents = {entity.name: entity.parent for entity in schema.entities}
    nodes: dict[str, Any] = {}
    for entity in schema.entities:
        source = next((item for item in entity.mappings if item.source and not item.table and not item.column), None)
        implied = _implied(entity.parent, parents)
        node: dict[str, Any] = {"label": entity.name}
        if implied:
            node = {"labels": {"identifier": entity.name, "implied": implied}}
        lost = {
            "mappings": [item for item in entity.mappings if item is not source],
            "definitions": entity.definitions,
        }
        body = {**node, **_term("entity type", entity.name, entity, lost)}
        if source:
            body["reference"] = source.source
        nodes[entity.name] = body
    return nodes


def _rel_counts(relation: RelationType) -> tuple[dict[str, Any], dict[str, dict[str, int]]]:
    """Keep a count only when the other end has at most one type.

    @param relation (RelationType): the relation type.
    @return (tuple): the dropped count fields, and the counts kept on each side.
    """
    lost: dict[str, Any] = {}
    counts: dict[str, dict[str, int]] = {"from": {}, "to": {}}
    for side, other in (("from", relation.to), ("to", relation.from_)):
        held = relation.from_ if side == "from" else relation.to
        many = len(other.types) > 1
        for key in _COUNTS:
            value = getattr(held, key)
            if value is None:
                continue
            if many:
                lost[f"{side}.{key}"] = True
            else:
                counts[side][key] = value
    return lost, counts


def _write_rels(schema: Schema) -> dict[str, Any]:
    """Render the relation types as OGS relationships, one per from and to pair.

    @param schema (Schema): the schema.
    @return (dict[str, Any]): the relationships by key.
    """
    relationships: dict[str, Any] = {}
    taken: set[str] = set()
    names = {entity.name for entity in schema.entities}
    for relation in schema.relations:
        rtype = normalize_rel_type(relation.type)
        froms = relation.from_.types or [""]
        tos = relation.to.types or [""]
        lost, counts = _rel_counts(relation)
        shared = _term("relation", rtype, relation, lost)
        pairs = [(source, target) for source in froms for target in tos]
        for source, target in pairs:
            key = rtype if len(pairs) == 1 else "__".join([rtype, source or "Any", target or "Any"])
            ends = []
            for name in (source, target):
                if not name:
                    ends.append({})
                elif name in names:
                    ends.append({"node": name})
                else:
                    ends.append({"label": name})
            relationships[_claim([key], taken)] = {
                "type": rtype,
                "from": {**ends[0], **counts["from"]},
                "to": {**ends[1], **counts["to"]},
                **shared,
            }
    return relationships


def to_ogs(schema: Schema) -> dict[str, Any]:
    """Render a schema as an Ontology Graph Specification document (3.1.0).

    @param schema (Schema): the schema.
    @return (dict[str, Any]): the OGS document.
    """
    ident = slug(schema.name or "") or "selfgraph"
    version = schema.version if schema.version else "1"
    out: dict[str, Any] = {"schema": OGS_SCHEMA, "version": version, "id": ident}
    if schema.name:
        out["name"] = schema.name
    _long("id", ident, 256)
    _long("name", schema.name, 256)
    _long("version", schema.version, 256)
    return {**out, "nodes": _write_nodes(schema), "relationships": _write_rels(schema)}


def _prop_kind(given: object, pattern: str | None, listed: list[str], where: str, warnings: list[str]) -> str:
    """Map an OGS property type to a SelfGraph type.

    @param given (object): the declared type, or None.
    @param pattern (str | None): the pattern, if any.
    @param listed (list[str]): the one_of values.
    @param where (str): the property location.
    @param warnings (list[str]): the running warnings.
    @return (str): the SelfGraph type.
    """
    if given is None and (pattern or listed):
        kind = "string"
    else:
        kind = _IMPORT.get(str(given or "").replace("_", " "), "json")
    if given is None:
        warnings.append(f"{where}: has no type, so it is read as {kind}")
    elif given != _EXPORT.get(kind) and str(given).replace("_", " ") != _EXPORT.get(kind):
        warnings.append(f"{where}: type {given} is read as {kind}")
    return kind


def _property(name: str, raw: object, where: str, named: bool, warnings: list[str]) -> dict[str, Any]:
    """Read one property.

    @param name (str): the map key.
    @param raw (object): the property.
    @param where (str): its location.
    @param named (bool): whether a 1.x name field is the real name.
    @param warnings (list[str]): the running warnings.
    @return (dict[str, Any]): the property, ready to validate.
    """
    raw = cast(Mapping[str, Any], _read(raw, where, "an object", False))
    _keys(raw, _PROP, where, warnings)
    own = cast(str | None, _read(raw.get("name"), f"{where}.name", "a string"))
    given = raw.get("type")
    if given is not None:
        _read(given, f"{where}.type", "a string", False)
    pattern = cast(str | None, _read(raw.get("pattern"), f"{where}.pattern", "a string"))
    listed = _names(raw.get("one_of"), f"{where}.one_of", True)
    kind = _prop_kind(given, pattern, listed, where, warnings)
    if own and not named:
        _lost(where, ["name"], warnings)
    whole = _whole_pattern(pattern) if pattern and kind == "string" else None
    lost: list[str] = []
    if pattern and whole is None:
        lost.append(f"pattern {pattern}")
    if listed and kind != "string":
        lost.append("one_of")
    key = _read(raw.get("key"), f"{where}.key", "true or false")
    unique = _read(raw.get("unique"), f"{where}.unique", "true or false")
    if key or unique:
        lost.append("uniqueness")
    lost.extend(item for item in ("aliases", "reference") if raw.get(item))
    if raw.get("dimension") is not None:
        lost.append("dimension")
    _lost(where, lost, warnings)
    required = bool(_read(raw.get("must_exist"), f"{where}.must_exist", "true or false") or key)
    return {
        "name": own if named and own else name,
        "type": kind,
        "description": _read(raw.get("description"), f"{where}.description", "a string"),
        "required": required,
        "enum": listed if kind == "string" and listed else None,
        "pattern": whole,
    }


def _constraint(item: object, at: str, properties: dict[str, dict[str, Any]], warnings: list[str]) -> None:
    """Apply one constraint to the properties it names.

    @param item (object): the constraint.
    @param at (str): its location.
    @param properties (dict[str, dict[str, Any]]): the properties by declared name.
    @param warnings (list[str]): the running warnings.
    @return (None): nothing.
    """
    raw = cast(Mapping[str, Any], _read(item, at, "an object", False))
    kind = raw.get("type")
    if kind not in ("EXISTS", "KEY", "PROPERTY_TYPE", "UNIQUE"):
        _fail(f"{at}.type", _KIND, kind)
    covered = _names(_read(raw.get("properties"), f"{at}.properties", "a list", False), f"{at}.properties")
    lost = [] if kind == "EXISTS" else [kind if kind == "PROPERTY_TYPE" else "uniqueness"]
    lost.extend(f"undeclared property {name}" for name in covered if name not in properties)
    if raw.get("name"):
        lost.append("name")
    _keys(raw, ("type", "properties", "name", "extensions"), at, warnings)
    _lost(at, lost, warnings)
    if kind in ("EXISTS", "KEY"):
        for name in covered:
            if name in properties:
                properties[name]["required"] = True


def _fields(raw: Mapping[str, Any], where: str, named: bool, warnings: list[str]) -> dict[str, Any]:
    """Read the description, aliases, and properties of a node or relationship.

    @param raw (Mapping[str, Any]): the node or relationship.
    @param where (str): its location.
    @param named (bool): whether a 1.x property name is the real name.
    @param warnings (list[str]): the running warnings.
    @return (dict[str, Any]): the shared fields.
    """
    properties: dict[str, dict[str, Any]] = {}
    seen: set[str] = set()
    declared = _read(raw.get("properties"), f"{where}.properties", "an object")
    for key, item in declared.items():
        at = f"{where}.properties.{key}"
        prop_name = cast(str, _read(key, f"{where}.properties key", "a non-empty string", False))
        prop = _property(prop_name, item, at, named, warnings)
        if prop["name"] in seen:
            raise ValidationError(f"{at}: property {prop['name']!r} is declared twice", field=at)
        seen.add(prop["name"])
        properties[str(key)] = prop
    constraints = _read(raw.get("constraints"), f"{where}.constraints", "an object")
    for key, item in constraints.items():
        _constraint(item, f"{where}.constraints.{key}", properties, warnings)
    return {
        "description": _read(raw.get("description"), f"{where}.description", "a string"),
        "aliases": _names(raw.get("aliases"), f"{where}.aliases"),
        "properties": list(properties.values()),
    }


def _parent_of(name: str, implied: list[str], declared: set[str], lines: Mapping[str, set[str]]) -> str | None:
    """Pick the implied label that covers the others as the parent.

    @param name (str): the entity name.
    @param implied (list[str]): its implied labels.
    @param declared (set[str]): the entity names in the document.
    @param lines (Mapping[str, set[str]]): each declared type with its implied labels.
    @return (str | None): the parent, or None when there is no single one.
    """
    above = [label for label in implied if label in declared and label != name]
    found = [label for label in above if name not in lines[label] and set(above) <= lines[label]]
    if len(found) == 1:
        return found[0]
    return None


def _take_parent_types(
    raws: Mapping[str, Any], parsed: dict[str, dict[str, Any]], lines: Mapping[str, set[str]], warnings: list[str]
) -> None:
    """Give a repeated property the type its parent type gives it, as a child cannot change it.

    @param raws (Mapping[str, Any]): the nodes by id.
    @param parsed (dict[str, dict[str, Any]]): the entity types by node id, updated in place.
    @param lines (Mapping[str, set[str]]): each type with its implied labels.
    @param warnings (list[str]): the running warnings.
    @return (None): nothing.
    """
    parents = {entity["name"]: entity["parent"] for entity in parsed.values()}
    kinds = {entity["name"]: {prop["name"]: prop for prop in entity["properties"]} for entity in parsed.values()}
    replaced: set[str] = set()
    for key, raw in sorted(raws.items(), key=lambda item: len(lines[parsed[str(item[0])]["name"]])):
        entity = parsed[str(key)]
        for (label, given), prop in zip((raw.get("properties") or {}).items(), entity["properties"], strict=True):
            above = entity["parent"]
            while above and prop["name"] not in kinds[above]:
                above = parents[above]
            kind = kinds[above][prop["name"]]["type"] if above else prop["type"]
            if kind == prop["type"]:
                continue
            where = f"nodes.{key}.properties.{label}"
            said = f"type {given['type']} is" if given.get("type") is not None else "has no type, so it is"
            replaced.add(f"{where}: {said} read as {prop['type']}")
            warnings.append(f"{where}: {said} read as {kind}, as in {above}")
            lost = ["one_of"] if prop["enum"] else []
            lost.extend([f"pattern {given['pattern']}"] if prop["pattern"] else [])
            _lost(where, lost, warnings)
            prop.update(type=kind, enum=None, pattern=None)
    warnings[:] = [warning for warning in warnings if warning not in replaced]


def _nodes(
    raws: Mapping[str, Any], named: bool, warnings: list[str]
) -> tuple[dict[str, dict[str, Any]], dict[str, set[str]], dict[str, set[str]], dict[str, str]]:
    """Read the nodes as entity types.

    @param raws (Mapping[str, Any]): the nodes by id.
    @param named (bool): whether a 1.x property name is the real name.
    @param warnings (list[str]): the running warnings.
    @return (tuple): the entity types by node id, sure labels, optional labels, and the location of each type.
    """
    parsed: dict[str, dict[str, Any]] = {}
    implied: dict[str, list[str]] = {}
    optional: dict[str, set[str]] = {}
    taken: dict[str, str] = {}
    places: dict[str, str] = {}
    for key, raw in raws.items():
        where = f"nodes.{key}"
        raw = cast(Mapping[str, Any], _read(raw, where, "an object", False))
        labels = cast(Mapping[str, Any], _read(raw.get("labels"), f"{where}.labels", "an object"))
        identifier = cast(str | None, _read(labels.get("identifier"), f"{where}.labels.identifier", "a string"))
        label = cast(str | None, _read(raw.get("label"), f"{where}.label", "a string"))
        name = identifier or label or cast(str, _read(key, "nodes key", "a non-empty string", False))
        if name in taken:
            raise ValidationError(f"{where}: label {name!r} is declared twice", field=f"{where}.label")
        taken[name] = str(key)
        places[name] = where
        implied[name] = _names(labels.get("implied"), f"{where}.labels.implied")
        may_have = _names(labels.get("optional"), f"{where}.labels.optional")
        optional[name] = set(may_have)
        _keys(raw, _NODE, where, warnings)
        _keys(labels, ("identifier", "implied", "optional", "extensions"), f"{where}.labels", warnings)
        lost = []
        if identifier and label and identifier != label:
            lost.extend([f"identifier {identifier}", f"label {label}"])
        lost.extend(f"optional label {item}" for item in dict.fromkeys(may_have))
        _lost(where, lost, warnings)
        reference = _read(raw.get("reference"), f"{where}.reference", "a string")
        parsed[str(key)] = {
            "name": name,
            "parent": None,
            "mappings": [{"source": reference}] if reference else [],
            **_fields(raw, where, named, warnings),
        }
    declared = set(implied)
    lines = {name: _lineage(name, implied) for name in implied}
    sure = {name: lines[name] | {name} for name in implied}
    for key, entity in parsed.items():
        name = entity["name"]
        entity["parent"] = _parent_of(name, implied[name], declared, lines)
        above = [label for label in implied[name] if label in declared and label != name]
        if above and entity["parent"] is None:
            warnings.append(f"nodes.{key}: implied labels {', '.join(above)} name no single parent")
        dropped = [f"implied label {item}" for item in implied[name] if item != name and item not in declared]
        _lost(f"nodes.{key}", dropped, warnings)
    _take_parent_types(raws, parsed, lines, warnings)
    return parsed, sure, optional, places


def _match_label(
    label: str,
    by_name: Mapping[str, dict[str, Any]],
    labels: Mapping[str, set[str]],
    index: Mapping[str, set[str]],
    order: Mapping[str, int],
) -> list[str]:
    """Find the entity types a relationship label names, dropping a parent that also has the label.

    @param label (str): the label.
    @param by_name (Mapping[str, dict[str, Any]]): the entity types by name.
    @param labels (Mapping[str, set[str]]): the labels of each type.
    @param index (Mapping[str, set[str]]): the entity names for each label.
    @param order (Mapping[str, int]): the declared position of each type.
    @return (list[str]): the entity names.
    """
    found = index.get(label, ())
    types = [name for name in found if not by_name[name]["parent"] or label not in labels[by_name[name]["parent"]]]
    return sorted(types, key=order.__getitem__)


def _end(
    raw: object,
    where: str,
    entities: dict[str, dict[str, Any]],
    by_name: dict[str, dict[str, Any]],
    sure: dict[str, set[str]],
    optional: dict[str, set[str]],
    sure_index: dict[str, set[str]],
    optional_index: dict[str, set[str]],
    order: dict[str, int],
    warnings: list[str],
) -> dict[str, Any]:
    """Read one end of a relationship.

    @param raw (object): the end.
    @param where (str): its location.
    @param entities (dict[str, dict[str, Any]]): the entity types by node id.
    @param by_name (dict[str, dict[str, Any]]): the entity types by name.
    @param sure (dict[str, set[str]]): the identifier and implied labels of each type.
    @param optional (dict[str, set[str]]): the optional labels of each type.
    @param sure_index (dict[str, set[str]]): entity names by sure label.
    @param optional_index (dict[str, set[str]]): entity names by optional label.
    @param order (dict[str, int]): the declared position of each type.
    @param warnings (list[str]): the running warnings.
    @return (dict[str, Any]): the endpoint.
    """
    raw = cast(Mapping[str, Any], _read(raw, where, "an object", False))
    _keys(raw, ("node", "label", "count", "min_count", "max_count"), where, warnings)
    node = cast(str | None, _read(raw.get("node"), f"{where}.node", "a string"))
    label = cast(str | None, _read(raw.get("label"), f"{where}.label", "a string"))
    exact = _read(raw.get("count"), f"{where}.count", "a whole number of at least 0")
    low = _read(raw.get("min_count"), f"{where}.min_count", "a whole number of at least 0")
    high = _read(raw.get("max_count"), f"{where}.max_count", "a whole number of at least 0")
    lost: list[str] = []
    may_lack = False
    if node:
        if node not in entities:
            raise ValidationError(f"{where}.node {node!r} is no node in the document", field=f"{where}.node")
        name = entities[node]["name"]
        if label and label not in sure[name]:
            lost.append(f"label {label}")
            may_lack = True
        types = [name]
    else:
        types = [label] if label else []
    if not node and label and entities:
        sure_types = _match_label(label, by_name, sure, sure_index, order)
        optional_types = [
            name for name in _match_label(label, by_name, optional, optional_index, order) if label not in sure[name]
        ]
        types = sorted([*sure_types, *optional_types], key=order.__getitem__)
        may_lack = bool(optional_types)
        if not types:
            raise ValidationError(f"{where}.label {label!r} is no label in the document", field=f"{where}.label")
    if exact is not None:
        lost.extend(key for key, value in zip(_COUNTS, (low, high), strict=True) if value not in (None, exact))
        low = high = exact
    if high == 0:
        lost.append("max_count 0")
        high = None
    if low is not None and high is not None and low > high:
        lost.extend(["min_count", "max_count"])
        low = high = None
    if may_lack:
        dropped = [key for key, value in (("min_count", low), ("max_count", high)) if value is not None]
        if dropped:
            lost.extend(f"{key}, as some nodes may not have label {label}" for key in dropped)
            low = high = None
    _lost(where, lost, warnings)
    return {"types": types, "min_count": low, "max_count": high}


def _by_label(labels: Mapping[str, set[str]]) -> dict[str, set[str]]:
    """Index entity names by each label they may have.

    @param labels (Mapping[str, set[str]]): the labels of each type.
    @return (dict[str, set[str]]): the entity names for each label.
    """
    index: dict[str, set[str]] = {}
    for name, line in labels.items():
        for label in line:
            index.setdefault(label, set()).add(name)
    return index


def _matched(types: list[str], index: Mapping[str, set[str]]) -> set[str] | None:
    """Return the entity types an end matches, or None when it matches every type.

    @param types (list[str]): the end types.
    @param index (Mapping[str, set[str]]): entity names by label.
    @return (set[str] | None): the matched names, or None for an open end.
    """
    if not types:
        return None
    names: set[str] = set()
    for label in types:
        found = index.get(label)
        if found:
            names.update(found)
        else:
            names.add(label)
    return names


def _shared(group: list[dict[str, Any]], side: str, index: Mapping[str, set[str]]) -> bool:
    """Report whether one entity type sits at this end of two relationships.

    @param group (list[dict[str, Any]]): the relationships of one type.
    @param side (str): from or to.
    @param index (Mapping[str, set[str]]): entity names by label.
    @return (bool): True when a count on that end would be stricter after the join.
    """
    if len(group) < 2:
        return False
    seen: set[str] = set()
    open_end = False
    for link in group:
        matched = _matched(link[side]["types"], index)
        if matched is None:
            if open_end or seen:
                return True
            open_end = True
            continue
        if open_end and matched:
            return True
        if seen & matched:
            return True
        seen.update(matched)
    return open_end and bool(seen)


def _join_side(
    group: list[dict[str, Any]],
    side: str,
    where: str,
    together: str,
    index: Mapping[str, set[str]],
    warnings: list[str],
) -> dict[str, Any]:
    """Join one end of the relationships of one type.

    @param group (list[dict[str, Any]]): the relationships.
    @param side (str): from or to.
    @param where (str): the relation location.
    @param together (str): the relationship locations.
    @param index (Mapping[str, set[str]]): entity names by label.
    @param warnings (list[str]): the running warnings.
    @return (dict[str, Any]): the joined end.
    """
    ends = [link[side] for link in group]
    lists = [end["types"] for end in ends]
    types = list(dict.fromkeys(name for names in lists for name in names)) if all(lists) else []
    joined: dict[str, Any] = {"types": types}
    shared = _shared(group, side, index)
    for key in _COUNTS:
        same = not shared and all(end[key] == ends[0][key] for end in ends)
        if same:
            joined[key] = ends[0][key]
        elif any(end[key] is not None for end in ends):
            warnings.append(f"{where}: left out {side}.{key}, as it does not hold for {together} together")
    return joined


def _join_properties(
    group: list[dict[str, Any]], where: str, together: str, warnings: list[str]
) -> list[dict[str, Any]]:
    """Join the properties of the relationships of one type.

    @param group (list[dict[str, Any]]): the relationships.
    @param where (str): the relation location.
    @param together (str): the relationship locations.
    @param warnings (list[str]): the running warnings.
    @return (list[dict[str, Any]]): the joined properties.
    """
    props: dict[str, list[dict[str, Any]]] = {}
    for prop in (item for link in group for item in link["properties"]):
        props.setdefault(prop["name"], []).append(prop)
    joined = []
    for name, items in props.items():
        prop = items[0]
        if len(items) < len(group) or any(other != prop for other in items):
            kind = prop["type"] if all(other["type"] == prop["type"] for other in items) else "json"
            warnings.append(f"{where}: property {name} is not the same in {together}, so it is read as optional {kind}")
            prop = {"name": name, "type": kind, "description": prop["description"]}
        joined.append(prop)
    return joined


def _all_paired(group: list[dict[str, Any]], froms: list[str], tos: list[str]) -> bool:
    """Report whether some relationship allows each from type with each to type.

    @param group (list[dict[str, Any]]): the relationships of one type.
    @param froms (list[str]): the joined from types.
    @param tos (list[str]): the joined to types.
    @return (bool): True when the join allows no new pair.
    """
    if len(group) == 1:
        return True
    using: dict[str, list[int]] = {}
    for i, link in enumerate(group):
        for source in link["from"]["types"] or [""]:
            using.setdefault(source, []).append(i)
    wanted = set(tos)
    return all(
        wanted <= {target for i in spots for target in group[i]["to"]["types"] or [""]}
        for spots in dict.fromkeys(tuple(using.get(source, ())) for source in froms)
    )


def _join(links: dict[str, dict[str, Any]], index: Mapping[str, set[str]], warnings: list[str]) -> dict[str, Any]:
    """Join the relationships of one type into one relation type.

    @param links (dict[str, dict[str, Any]]): the relationships by location.
    @param index (Mapping[str, set[str]]): entity names by label.
    @param warnings (list[str]): the running warnings.
    @return (dict[str, Any]): the relation type.
    """
    group = list(links.values())
    together = ", ".join(links)
    joined = dict(group[0])
    where = f"relation {joined['type']}"
    for side in _ENDS:
        joined[side] = _join_side(group, side, where, together, index, warnings)
    if not _all_paired(group, joined["from"]["types"] or [""], joined["to"]["types"] or [""]):
        warnings.append(f"{where}: joins {together}, so each from type allows every to type")
    described = list(dict.fromkeys(link["description"] for link in group if link["description"]))
    if len(described) > 1:
        warnings.append(f"{where}: keeps only the first description of {together}")
    joined["description"] = next(iter(described), None)
    joined["aliases"] = list(dict.fromkeys(alias for link in group for alias in link["aliases"]))
    joined["properties"] = _join_properties(group, where, together, warnings)
    return joined


def _keep_aliases(
    items: list[dict[str, Any]],
    places: Mapping[str, str],
    name_of: Callable[[dict[str, Any]], str],
    key_of: Callable[[str], str],
    warnings: list[str],
) -> None:
    """Keep the first use of an alias and warn about a later type that repeats it.

    @param items (list[dict[str, Any]]): the entity or relation types, in document order.
    @param places (Mapping[str, str]): the location of each type.
    @param name_of (Callable): the type name.
    @param key_of (Callable): the alias key used for clashes.
    @param warnings (list[str]): the running warnings.
    @return (None): nothing.
    """
    owners: dict[str, dict[str, Any]] = {}
    for item in items:
        owners[key_of(name_of(item))] = item
    for item in items:
        kept = []
        for alias in item["aliases"]:
            try:
                key = key_of(alias)
            except ValidationError:
                kept.append(alias)
                continue
            owner = owners.get(key)
            if owner is None or owner is item:
                owners[key] = item
                kept.append(alias)
                continue
            where = places[name_of(item)]
            warnings.append(f"{where}: left out alias {alias}, as {name_of(owner)} already has it")
        item["aliases"] = kept


def from_ogs(data: Mapping[str, Any]) -> tuple[dict[str, Any], list[str]]:
    """Map an Ontology Graph Specification document to the fields of a schema.

    @param data (Mapping[str, Any]): the OGS document.
    @return (tuple[dict[str, Any], list[str]]): the schema fields and the warnings.
    """
    data = cast(Mapping[str, Any], _read(data, "ogs document", "an object", False))
    warnings: list[str] = []
    schema = data.get("schema")
    if not isinstance(schema, str) or _URL.fullmatch(schema) is None:
        _fail("schema", _URL_WANTED, schema)
    version = data.get("version")
    if not isinstance(version, str):
        _fail("version", "a string", version)
    ident = cast(str, _read(data.get("id"), "id", "a non-empty string", False))
    name = cast(str | None, _read(data.get("name"), "name", "a string"))
    named = bool(re.search(r"/ontology-graph-spec/1(?:\.|/|$)", cast(str, schema)))
    _keys(data, _TOP, "document", warnings)
    lost = []
    if ident != (slug(name or "") or "selfgraph"):
        lost.append("id")
    if data.get("description"):
        lost.append("description")
    _lost("document", lost, warnings)
    entities, sure, optional, places = _nodes(
        cast(Mapping[str, Any], _read(data.get("nodes"), "nodes", "an object")), named, warnings
    )
    labels = {name: sure[name] | optional[name] for name in sure}
    index = _by_label(labels)
    by_name = {entity["name"]: entity for entity in entities.values()}
    sure_index = _by_label(sure)
    optional_index = _by_label(optional)
    order = {name: i for i, name in enumerate(by_name)}
    links: dict[str, dict[str, dict[str, Any]]] = {}
    rel_places: dict[str, str] = {}
    relationships = cast(Mapping[str, Any], _read(data.get("relationships"), "relationships", "an object"))
    for key, raw in relationships.items():
        where = f"relationships.{key}"
        raw = cast(Mapping[str, Any], _read(raw, where, "an object", False))
        rel_type = cast(str, _read(raw.get("type"), f"{where}.type", "a non-empty string", False))
        rtype = normalize_rel_type(rel_type)
        _keys(raw, _REL, where, warnings)
        if raw.get("reference"):
            _lost(where, ["reference"], warnings)
        ends = {
            side: _end(
                _read(raw.get(side), f"{where}.{side}", "an object", False),
                f"{where}.{side}",
                entities,
                by_name,
                sure,
                optional,
                sure_index,
                optional_index,
                order,
                warnings,
            )
            for side in _ENDS
        }
        links.setdefault(rtype, {})[where] = {"type": rtype, **ends, **_fields(raw, where, named, warnings)}
        rel_places.setdefault(rtype, where)
    entity_list = list(entities.values())
    _keep_aliases(entity_list, places, lambda item: item["name"], casefold, warnings)
    relations = [_join(group, index, warnings) for group in links.values()]
    _keep_aliases(relations, rel_places, lambda item: item["type"], normalize_rel_type, warnings)
    return {"name": name, "version": version, "entities": entity_list, "relations": relations}, warnings
