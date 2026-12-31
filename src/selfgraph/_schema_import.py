from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from ._export import _OSSIE_JSON, _OSSIE_TYPES, OSSIE_VERSION
from ._neo4j_schema import _items, _object, _text
from .errors import ValidationError
from .ids import normalize_rel_type, type_name

__all__ = ["from_ossie"]

_OSSIE_VALUES = {
    **{ossie: name for name, ossie in _OSSIE_TYPES.items()},
    "Date": "datetime",
    "Decimal": "float",
}


@dataclass
class _Link:
    label: str
    source: str
    targets: list[str]
    description: str | None
    caps: dict[str, int | None]
    exported: bool


def _lost(where: str, names: Iterable[str], warnings: list[str]) -> None:
    """Record what one item of the source document holds that a schema cannot.

    @param where (str): the item.
    @param names (Iterable[str]): what is lost, repeats allowed.
    @param warnings (list[str]): the running warnings, extended in place.
    @return (None): nothing.
    """
    unique = list(dict.fromkeys(names))
    if unique:
        warnings.append(f"{where}: left out {', '.join(unique)}")


def _described(raw: Mapping[str, Any], where: str) -> str | None:
    """Read an optional description.

    @param raw (Mapping[str, Any]): the object holding it.
    @param where (str): its location, for the error message.
    @return (str | None): the description, None when it is absent or empty.
    """
    text = raw.get("description")
    if text is not None and not isinstance(text, str):
        raise ValidationError(f"{where}.description must be a string, got {type_name(text)}", field="description")
    return text or None


def _lineage(name: str, extends: Mapping[str, list[str]]) -> set[str]:
    """Collect a concept and every concept it extends, directly or not.

    @param name (str): the concept.
    @param extends (Mapping[str, list[str]]): what each concept extends.
    @return (set[str]): the names.
    """
    line = {name}
    queue = [name]
    for current in queue:
        for base in extends.get(current, []):
            if base not in line:
                line.add(base)
                queue.append(base)
    return line


def _relations(links: dict[str, list[_Link]], lines: list[set[str]], warnings: list[str]) -> list[dict[str, Any]]:
    """Join the links of each relation type into one relation, dropping a max_count they do not share.

    A max_count is also dropped when the join would make it stricter: a cap on the to side counts every from type
    together, and two links that one entity type has, its own or inherited, would share its cap. Only a document read
    without loss, whose links are all as the export writes them, keeps the caps it joins.

    @param links (dict[str, list[_Link]]): the links by normalized relation type.
    @param lines (list[set[str]]): each entity type with every type it extends.
    @param warnings (list[str]): the running warnings, extended in place.
    @return (list[dict[str, Any]]): the relations, ready to validate.
    """
    relations = []
    lossless = not warnings
    for rtype, group in links.items():
        labels = ", ".join(link.label for link in group)
        by_source: dict[str, set[str]] = {}
        for link in group:
            by_source.setdefault(link.source, set()).update(link.targets or [""])
        reach = list(by_source.values())
        written = [f"{s}.{rtype}" + (f"_{t}" if len(ts) > 1 else "") for s, ts in by_source.items() for t in ts]
        alike = all(link.exported and link.caps == group[0].caps for link in group)
        exported = lossless and alike and all(targets == reach[0] for targets in reach)
        exported = exported and sorted(written) == sorted(link.label for link in group)
        repeated = not exported and any(sum(link.source in line for link in group) > 1 for line in lines)
        if repeated or any(targets != reach[0] for targets in reach):
            warnings.append(f"relation {rtype}: joins {labels}, so each from type allows every to type")
        ends: dict[str, dict[str, Any]] = {"from": {}, "to": {}}
        for side in ("from", "to"):
            caps = [link.caps[side] for link in group]
            stricter = repeated or (side == "to" and len(by_source) > 1 and not exported)
            if len(set(caps)) == 1 and not stricter:
                ends[side] = {"max_count": caps[0]}
            elif any(caps):
                warnings.append(
                    f"relation {rtype}: left out {side}.max_count, as it does not hold for {labels} together"
                )
        described = list(dict.fromkeys(link.description for link in group if link.description))
        if len(described) > 1:
            warnings.append(f"relation {rtype}: keeps only the first description of {labels}")
        targets = [] if any(not link.targets for link in group) else [t for link in group for t in link.targets]
        relations.append(
            {
                "type": rtype,
                "description": described[0] if described else None,
                "from": {"types": list(by_source), **ends["from"]},
                "to": {"types": list(dict.fromkeys(targets)), **ends["to"]},
            }
        )
    return relations


def _value_type(name: str, values: dict[str, list[str]], warnings: list[str]) -> str:
    """Find the property type of an Ossie value type through the value types it extends.

    @param name (str): the value type.
    @param values (dict[str, list[str]]): what each declared value type extends.
    @param warnings (list[str]): the running warnings, extended in place.
    @return (str): the property type, string when no built-in value type is reached.
    """
    queue, seen = [name], set()
    for current in queue:
        if current not in values and current in _OSSIE_VALUES:
            return _OSSIE_VALUES[current]
        if current not in seen:
            seen.add(current)
            queue.extend(values.get(current, []))
    warnings.append(f"value type {name}: extends no built-in value type, so it is read as string")
    return "string"


def _is_json_type(raw: Mapping[str, Any]) -> bool:
    """Tell whether a value type is the one to_ossie declares for json properties, whatever its name.

    @param raw (Mapping[str, Any]): the value type concept.
    @return (bool): true when it holds exactly what the export writes.
    """
    return {key: value for key, value in raw.items() if key != "name"} == _OSSIE_JSON


def _ossie_link(
    owner: str, name: str, target: str, relationship: Mapping[str, Any], lost: list[str]
) -> tuple[str, _Link]:
    """Read an Ossie relationship between two entity types.

    @param owner (str): the concept that declares it.
    @param name (str): its name.
    @param target (str): the concept in its one role.
    @param relationship (Mapping[str, Any]): the relationship.
    @param lost (list[str]): what the relationship loses, extended in place.
    @return (tuple[str, _Link]): the normalized relation type and the link.
    """
    role = relationship["roles"][0]
    verbalizes = relationship.get("verbalizes")
    placeholder = f"{target}:other" if target == owner else target

    def exported(rtype: str) -> bool:
        return verbalizes == [f"{{{owner}}} {rtype.lower().replace('_', ' ')} {{{placeholder}}}"]

    rtype = normalize_rel_type(name)
    base = name.removesuffix(f"_{target}")
    if base != name and exported(base):
        rtype = normalize_rel_type(base)
    if role.get("name") not in (None, "other" if target == owner else None):
        lost.append("role name")
    if verbalizes is not None and not exported(rtype):
        lost.append("verbalizes")
    multiplicity = relationship.get("multiplicity")
    caps = {
        "from": 1 if multiplicity else None,
        "to": 1 if multiplicity == "OneToOne" else None,
    }
    targets = [] if target == "Any" else [target]
    return rtype, _Link(
        f"{owner}.{name}", owner, targets, _described(relationship, f"{owner}.{name}"), caps, exported(rtype)
    )


def from_ossie(data: Mapping[str, Any]) -> tuple[dict[str, Any], list[str]]:
    """Map an Apache Ossie ontology document to the fields of a schema, as Schema.from_ossie describes.

    @param data (Mapping[str, Any]): the Ossie document.
    @return (tuple[dict[str, Any], list[str]]): the schema as a mapping, ready to validate, and the warnings.
    """
    data = _object(data, "ossie ontology")
    warnings: list[str] = []
    key = "concepts" if "concepts" in data else "ontology"
    raws = [_object(raw, f"{key}[{i}]") for i, raw in enumerate(_items(data, key, "ossie ontology"))]
    if not raws:
        raise ValidationError("an Ossie ontology needs at least one concept in concepts", field="concepts")
    _lost("ontology", (k for k in data if k not in ("version", "name", key)), warnings)
    if data.get("version") not in (None, OSSIE_VERSION):
        warnings.append(f"ontology: version {data['version']} is read as {OSSIE_VERSION}")
    concepts: dict[str, list[tuple[str, Mapping[str, Any]]]] = {"EntityType": [], "ValueType": []}
    seen: set[str] = set()
    for i, raw in enumerate(raws):
        name = _text(raw["name"] if "name" in raw else raw.get("concept"), f"{key}[{i}].name")
        if name in seen:
            raise ValidationError(f"{key}[{i}].name {name!r} is declared twice", field=f"{key}[{i}].name")
        seen.add(name)
        if raw.get("type") not in ("EntityType", "ValueType"):
            raise ValidationError(f"{key}[{i}].type must be 'EntityType' or 'ValueType'", field=f"{key}[{i}].type")
        concepts[raw["type"]].append((name, raw))
    entity_names = {name for name, _ in concepts["EntityType"]}
    values = {
        name: [_text(base, f"{name}.extends") for base in _items(raw, "extends", name)]
        for name, raw in concepts["ValueType"]
    }
    json_types = {name for name, raw in concepts["ValueType"] if _is_json_type(raw)}
    for name, raw in concepts["ValueType"]:
        if name in json_types:
            continue
        warnings.append(f"value type {name}: read as {_value_type(name, values, warnings)}")
        _lost(f"value type {name}", (k for k in raw if k not in ("name", "concept", "type", "extends")), warnings)
    entities = []
    links: dict[str, list[_Link]] = {}
    extends: dict[str, list[str]] = {}
    for owner, raw in concepts["EntityType"]:
        bases = [_text(base, f"{owner}.extends") for base in _items(raw, "extends", owner)]
        bases = [base for base in bases if base != "Any" or "Any" in entity_names]
        extends[owner] = bases
        parent = next((base for base in bases if base in entity_names), None)
        kept = ("name", "concept", "type", "description", "extends", "relationships")
        _lost(owner, [k for k in raw if k not in kept] + [f"extends {b}" for b in bases if b != parent], warnings)
        properties: list[dict[str, Any]] = []
        for i, item in enumerate(_items(raw, "relationships", owner)):
            relationship = _object(item, f"{owner}.relationships[{i}]")
            name = _text(relationship.get("name"), f"{owner}.relationships[{i}].name")
            where = f"{owner}.{name}"
            roles = [_object(role, f"{where}.roles") for role in _items(relationship, "roles", where)]
            if len(roles) > 1:
                warnings.append(f"{where}: left out, as it relates more than two concepts")
                continue
            target = _text(roles[0].get("concept"), f"{where}.roles[0].concept") if roles else "Boolean"
            known = ("name", "description", "roles", "multiplicity", "verbalizes")
            multiplicity = relationship.get("multiplicity")
            if multiplicity not in (None, "ManyToOne", "OneToOne"):
                raise ValidationError(f"{where}.multiplicity must be 'ManyToOne' or 'OneToOne'", field="multiplicity")
            lost = [k for k in relationship if k not in known]
            lost += [f"role {k}" for role in roles for k in role if k not in ("concept", "name")]
            has_value = relationship.get("verbalizes") == [f"{{{owner}}} has {name} {{{target}}}"]
            is_value = not roles or (has_value and target in _OSSIE_TYPES.values())
            if not is_value and (target in entity_names or (target == "Any" and target not in values)):
                rtype, link = _ossie_link(owner, name, target, relationship, lost)
                link.targets = [target] if target in entity_names else []
                links.setdefault(rtype, []).append(link)
            elif target in values or target in _OSSIE_VALUES:
                mapped = "json" if target in json_types else _value_type(target, values, [])
                if roles and multiplicity is None:
                    warnings.append(f"{where}: may hold several values, so it is read as json")
                    mapped = "json"
                lost += ["OneToOne multiplicity"] if multiplicity == "OneToOne" else []
                lost += ["role name"] if roles and "name" in roles[0] else []
                if relationship.get("verbalizes") is not None and not has_value:
                    lost.append("verbalizes")
                properties.append({"name": name, "type": mapped, "description": _described(relationship, where)})
            else:
                warnings.append(f"{where}: left out, as concept {target} is not declared")
                continue
            _lost(where, lost, warnings)
        entities.append(
            {"name": owner, "description": _described(raw, owner), "parent": parent, "properties": properties}
        )
    lines = [_lineage(name, extends) for name in extends]
    return {"name": data.get("name"), "entities": entities, "relations": _relations(links, lines, warnings)}, warnings
