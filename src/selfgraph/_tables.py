from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from typing import Any

from ._unicode import ALNUM_CLASS, lower, upper
from .errors import ValidationError
from .ids import type_name
from .terms import _spaced, stem

__all__ = ["from_tables"]

_WORD = re.compile(f"[{ALNUM_CLASS}]+")
_QUOTED = re.compile(r"'[^']*'?")
_TYPES = (
    (re.compile(r"^_|\[|array|range"), "string"),
    (
        re.compile(r"(?<![a-z0-9_])(?:list|map|multiset|nested|record|row|struct|tuple|union|variant)\s*[<(]"),
        "string",
    ),
    *(
        (re.compile(rf"(?<![a-z0-9_])(?:{names})(?![a-z0-9_])"), mapped)
        for names, mapped in (
            (r"bool(?:ean|8)?", "boolean"),
            (r"jsonb?", "json"),
            (
                r"(?:small|second)?date(?:time)?(?:offset|v?\d+)?"
                r"|time(?:stamp)?(?:_?(?:[ln]?tz|[mnu]?s|sec|millis|micros|nanos)|\d+)?",
                "datetime",
            ),
            (
                r"(?:binary_|pls_|simple_)?u?(?:tiny|small|medium|big|huge|byte|var)?int(?:eger|\d*)|(?:big|small)?serial\d*",
                "integer",
            ),
            (
                r"(?:binary_|simple_|half_|scaled_|small|dec|b)?float\d*|(?:binary_|simple_)?double(?:_precision|\d*)"
                r"|real|(?:big|small)?(?:numeric|decimal)(?:v?\d+)?|(?:small)?money|number",
                "float",
            ),
        )
    ),
)


def _words(name: str) -> list[str]:
    """Split a table or column name into lowercase words, dropping any schema qualifier.

    @param name (str): the name, such as sales.invoice_lines or InvoiceLines.
    @return (list[str]): the words.
    """
    return [lower(w) for w in _WORD.findall(_spaced(name.rsplit(".", 1)[-1]))]


def _type_name(table: str) -> str:
    """Name the entity type for a table: its words in PascalCase with the last one singular.

    @param table (str): the table name.
    @return (str): the entity type name.
    """
    words = _words(table)
    if not words:
        raise ValidationError(f"tables: table name {table!r} has no letters or digits")
    words[-1] = stem(words[-1])
    return "".join(upper(w[:1]) + w[1:] for w in words)


def _property_type(sql_type: object) -> str:
    """Map a SQL column type to the nearest SelfGraph property type by whole words, ignoring quoted values.

    @param sql_type (object): the column type text, or None.
    @return (str): the property type, string when nothing closer fits.
    """
    text = _QUOTED.sub("", str(sql_type or "")).lower()
    for pattern, mapped in _TYPES:
        if pattern.search(text):
            return mapped
    return "string"


def from_tables(tables: Sequence[Mapping[str, Any]], name: str | None = None) -> dict[str, Any]:
    """Draft a schema mapping from table metadata, as Schema.from_tables describes.

    @param tables (Sequence[Mapping[str, Any]]): each table's name, optional description, and columns.
    @param name (str | None): the schema name.
    @return (dict[str, Any]): the schema as a mapping, ready to validate.
    """
    from .retrieval import _token_list

    if isinstance(tables, str | Mapping) or not isinstance(tables, Sequence):
        raise ValidationError(f"tables must be a list of table mappings, got {type_name(tables)}")
    names: dict[str, str] = {}
    short_names: dict[str, list[str]] = {}
    for i, table in enumerate(tables):
        if not isinstance(table, Mapping) or not isinstance(table.get("name"), str):
            raise ValidationError(f"tables[{i}]: each table needs a name")
        names[table["name"]] = _type_name(table["name"])
        group = short_names.setdefault(table["name"].rsplit(".", 1)[-1], [])
        if table["name"] not in group:
            group.append(table["name"])
    full_names = set(names)
    type_names = list(names.values())
    for table_name, etype in list(names.items()):
        if "." in table_name and type_names.count(etype) > 1:
            names[table_name] = _type_name(table_name.replace(".", "_"))
    for table_name, etype in list(names.items()):
        names.setdefault(table_name.rsplit(".", 1)[-1], etype)
    entities: list[dict[str, Any]] = []
    relations: dict[str, dict[str, Any]] = {}
    for i, table in enumerate(tables):
        etype = names[table["name"]]
        qualified = table["name"] if etype == _type_name(table["name"]) else table["name"].replace(".", "_")
        phrase = " ".join(_words(qualified))
        properties = []
        columns = table.get("columns")
        if columns is not None and (isinstance(columns, str | Mapping) or not isinstance(columns, Sequence)):
            raise ValidationError(
                f"tables[{i}].columns must be a list of column mappings, got {type_name(columns)}", field="columns"
            )
        for j, column in enumerate(columns or ()):
            if not isinstance(column, Mapping) or not isinstance(column.get("name"), str):
                raise ValidationError(f"tables[{i}].columns[{j}]: each column needs a name")
            target = column.get("references")
            if target is not None:
                if isinstance(target, str) and target not in full_names:
                    matches = short_names.get(target, [])
                    if len(matches) > 1:
                        raise ValidationError(
                            f"tables[{i}].columns[{j}].references: ambiguous table {target!r}: "
                            f"matches {', '.join(repr(match) for match in matches)}"
                        )
                if not isinstance(target, str) or target not in names:
                    raise ValidationError(f"tables[{i}].columns[{j}].references: unknown table {target!r}")
                own = [w for w in _words(column["name"]) if w != "id"] or _words(target)
                rtype = "HAS_" + upper("_".join(own))
                relation = relations.setdefault(
                    rtype, {"type": rtype, "from": {"types": [], "max_count": 1}, "to": {"types": []}}
                )
                for side, value in (("from", etype), ("to", names[target])):
                    if value not in relation[side]["types"]:
                        relation[side]["types"].append(value)
                continue
            properties.append(
                {
                    "name": column["name"],
                    "type": _property_type(column.get("type")),
                    "required": column.get("nullable") is False,
                    "description": column.get("description"),
                }
            )
        entities.append(
            {
                "name": etype,
                "description": table.get("description"),
                "synonyms": [s for s in dict.fromkeys([phrase, " ".join(_words(etype))]) if _token_list(s)],
                "properties": properties,
                "mappings": [{"table": table["name"]}],
            }
        )
    return {"name": name, "entities": entities, "relations": list(relations.values())}
