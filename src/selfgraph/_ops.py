from __future__ import annotations

import asyncio
import logging
import math
import re
import secrets
import time
from bisect import bisect_left, bisect_right
from collections import Counter
from collections.abc import AsyncIterator, Awaitable, Callable, Collection, Hashable, Iterable, Mapping, Sequence
from contextlib import asynccontextmanager
from contextvars import ContextVar
from datetime import date, datetime, timedelta, timezone
from functools import lru_cache, partial
from typing import Any, NamedTuple, TypeGuard, TypeVar, cast, get_args

from pydantic import BaseModel

from . import ids as _ids
from ._serde import (
    ABOUT_DROPPED,
    EDGE_TYPES,
    L_CHUNK,
    L_EMBEDDING,
    L_ENTITY,
    L_EVIDENCE,
    L_MERGE,
    L_MERGE_ENTRY,
    L_PROFILE,
    L_SCHEDULE,
    L_SCHEMA,
    L_SOURCE,
    L_SOURCE_COUNT,
    L_SOURCE_VERSION,
    L_STEP,
    L_TOMBSTONE,
    L_TRACE,
    L_WRITE_GENERATION,
    LABELS,
    PREFERENCE_EDGE_TYPES,
    R_CONSIDERED,
    R_FROM,
    R_HAS_CHUNK,
    R_HAS_PROFILE,
    R_HAS_STEP,
    R_HAS_VERSION,
    R_MADE_DECISION,
    R_RESULTED_IN,
    R_TO,
    _dumps,
    _loads,
    _parse_iso,
    _stored_json,
    aware,
    child_edge_id,
    decode_entity,
    decode_evidence,
    decode_preference,
    decode_relation,
    decode_source_version,
    decode_trace,
    encode_entity_props,
    encode_evidence_props,
    encode_preference_props,
    encode_relation_props,
    encode_trace_props,
    from_iso,
    json_iso,
    now,
    preference_edge_type,
    preference_stance_of,
    time_problem,
    to_iso,
)
from ._unicode import ALNUM_CLASS, LazyPattern, casefold, lower, unfold
from .errors import (
    RETYPE_HINT,
    ConflictError,
    NotFoundError,
    StoreError,
    TransientError,
    ValidationError,
    error_reason,
)
from .ids import _has_control, _require_id_size, _unstorable, type_name
from .models import (
    CorrectedPreference,
    CorrectedRelation,
    DecisionStep,
    DecisionTrace,
    DecisionTraceInput,
    Entity,
    EntityInput,
    Evidence,
    EvidenceInput,
    EvidenceRecord,
    Extraction,
    HeldFact,
    InsertResult,
    InsertWarning,
    NamespaceInfo,
    Preference,
    PreferenceInput,
    Relation,
    RelationInput,
    SchemaViolation,
    SourceInfo,
    Stance,
    Status,
    StatusChange,
    _entity_error,
    as_input,
    check_options,
    suggest_key,
)
from .protocols import GraphPrimitives

_RESERVED_LABELS = frozenset(lower(t) for t in LABELS)
_SCHEDULE_MONTH = re.compile(r"m[0-9]{6}")
_NAMESPACE_SEPARATORS = re.compile(r"[-_. ]+")
_SCHEDULE_BUCKET = 32
_TURN = 0.01
_turned = [0.0]
_ALNUM = LazyPattern(f"[{ALNUM_CLASS}]")
_NO_DELETES = {
    "deleted_entities": 0,
    "deleted_relation_versions": 0,
    "deleted_decisions": 0,
    "deleted_preference_versions": 0,
    "restored_relations": 0,
}
_ENTITY_UPDATE_FIELDS = ("type", "name", "aliases", "external_ids", "properties", "remove_aliases", "remove_properties")
_RELATION_UPDATE_FIELDS = ("set_properties", "remove_properties", "clear", "event_time", "evidence")
_NEVER = datetime.min.replace(tzinfo=timezone.utc)
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_ENDPOINT_HINT = "create the entities first, then reference them by id ('type:name')"
_DECISION_UPDATE_FIELDS = (
    "title",
    "steps",
    "actor_entity",
    "summary",
    "rationale",
    "outcome_entity",
    "alternative_entities",
    "status",
    "event_time",
)
PREFERENCE_CLEARABLE = ("strength", "about_entity", "event_time")
DECISION_CLEARABLE = (
    "actor_entity",
    "summary",
    "rationale",
    "outcome_entity",
    "alternative_entities",
    "steps",
    "event_time",
)
_SKEW = timedelta(minutes=1)
_PAGE = 500
_BATCH = 1000
_JSON_ATOMS = frozenset({str, int, bool, type(None)})
_MAX_PAGE = 8000
_TYPE_PREFIXES = 64
_RELATION_ID_BATCH = 256
_EXISTS_BATCH = 256
_KEY_READS = 4
_log = logging.getLogger(__name__)
_T = TypeVar("_T")
_Version = TypeVar("_Version", bound=Relation | Preference)
_WRITE_GENERATION_SLOTS = 16

SchemaCheck = Callable[..., Awaitable[None]]


def _require_id_matches_type(eid: str, type: str) -> None:
    """Reject an entity id whose type prefix is not the id form of the entity's type.

    @param eid (str): the canonical entity id.
    @param type (str): the entity type, after schema alias canonicalization.
    @return (None): nothing; raises ValidationError when the prefix and the type differ.
    """
    expected = _ids.slug(type)
    if eid.split(":", 1)[0] != expected:
        raise ValidationError(f"id {eid!r} does not match type {type!r} (expected prefix '{expected}:')")


@lru_cache(maxsize=1024)
def _is_plain_type(type: str) -> bool:
    """Tell whether an entity type is unreserved ASCII letters and digits, which passes every check on a type.

    @param type (str): the entity type.
    @return (bool): True for such a type.
    """
    return type.isascii() and type.isalnum() and lower(type) not in _RESERVED_LABELS


@_ids._memo
def _validate_entity_identity(eid: str, type: str, name: str) -> None:
    """Validate an entity's type, name, and resolved id before writing.

    @param eid (str): the resolved entity id.
    @param type (str): the entity type, used as a backend label.
    @param name (str): the entity name.
    @return (None): nothing; raises ValidationError on an empty, reserved, or oversized identity.
    """
    if not isinstance(eid, str):
        raise ValidationError(f"entity id must be a string, got {eid.__class__.__name__}")
    if not isinstance(type, str) or not isinstance(name, str) or not type.strip() or not name.strip():
        raise ValidationError(
            "entity type and name cannot be empty; an entity needs both, e.g. type='Person', name='Jane Doe'",
            field="type" if not isinstance(type, str) or not type.strip() else "name",
        )
    plain = _is_plain_type(type)
    if not plain:
        if lower(type.strip()) in _RESERVED_LABELS:
            raise ValidationError(f"entity type {type!r} is reserved for internal use; choose another type")
        if "`" in type:
            raise ValidationError("entity type cannot contain a backtick")
        _ids._reject_type_colon(type)
    if _has_control(name) or _has_control(type):
        raise ValidationError("entity type and name cannot contain control or surrogate characters")
    if not plain and not all(_ALNUM.match(ch) or ch in " _-." or _ids._is_mark(ch) for ch in type):
        raise ValidationError(f"entity type {type!r} can only contain letters, digits, spaces, '_', '-', and '.'")
    if _has_control(eid):
        raise ValidationError("entity id cannot contain control or surrogate characters")
    _ids._require_entity_shape(eid)
    prefix_part = eid.split(":", 1)[0]
    if lower(prefix_part) in _ids.RESERVED_ID_PREFIXES:
        raise ValidationError(f"entity id prefix {prefix_part!r} is reserved for internal use")
    _require_id_size("entity", eid)


def _reject_reserved_rel_type(rtype: str, given: str) -> None:
    """Reject a relation type that names one of SelfGraph's internal edge types.

    @param rtype (str): the normalized relation type.
    @param given (str): the type as the caller wrote it, for the message.
    @return (None): nothing; raises ValidationError on a reserved type.
    """
    if rtype in EDGE_TYPES:
        raise ValidationError(f"relation type {given!r} is reserved for internal use; choose another type")


def _same_strength(left: float | None, right: float | None) -> bool:
    """Compare two preference strengths, allowing for FalkorDB returning a stored float at 15 significant digits.

    @param left (float | None): the first strength.
    @param right (float | None): the second strength.
    @return (bool): whether they are the same strength.
    """
    if left is None or right is None:
        return left is right
    return math.isclose(left, right, rel_tol=1e-14)


def _validate_strength(strength: float | None) -> None:
    """Validate a preference strength is a real number in the unit interval.

    @param strength (float | None): the strength to check, or None.
    @return (None): nothing; raises ValidationError when non-numeric or out of range.
    """
    if strength is not None:
        _ids._require_unit("preference strength", strength)


_require_text = _ids._require_str


def _require_int(field: str, value: object) -> None:
    """Validate a value is an integer or a whole finite float, excluding bool.

    @param field (str): the field name for the error message.
    @param value (object): the value to check.
    @return (None): nothing; raises ValidationError when not an integer.
    """
    if isinstance(value, bool) or not (
        isinstance(value, int) or (isinstance(value, float) and math.isfinite(value) and value.is_integer())
    ):
        raise ValidationError(f"{field} must be an integer, got {type_name(value)}", field=field)


def _require_bool(name: str, value: object) -> None:
    """Validate a flag is a real boolean, so a truthy string never flips an option.

    @param name (str): the argument name for the error message.
    @param value (object): the value to check.
    @return (None): nothing; raises ValidationError otherwise.
    """
    if not isinstance(value, bool):
        raise ValidationError(f"{name} must be a boolean, got {type_name(value)}", field=name)


def _require_optional_text(field: str, value: object, *, lines: bool = False) -> None:
    """Validate a value is a string or None.

    @param field (str): the field name for the error message.
    @param value (object): the value to check.
    @param lines (bool): allow tabs and line breaks, for free text such as a rationale.
    @return (None): nothing; raises ValidationError when not a string or None.
    """
    if value is not None and not isinstance(value, str):
        raise ValidationError(f"{field} must be a string or None, got {type_name(value)}")
    if value is not None and _has_control(value, lines=lines):
        raise ValidationError(f"{field} cannot contain control or surrogate characters")


async def take_turn() -> None:
    """Let other tasks on the event loop run once 10 ms passed since the last turn, so a large write does not stall."""
    if time.perf_counter() - _turned[0] >= _TURN:
        await asyncio.sleep(0)
        _turned[0] = time.perf_counter()


def _require_datetime(field: str, value: object) -> None:
    """Validate a value is a datetime or None.

    @param field (str): the field name for the error message.
    @param value (object): the value to check.
    @return (None): nothing; raises ValidationError when not a datetime.
    """
    if value is None:
        return
    if not isinstance(value, datetime):
        raise ValidationError(f"{field} must be a datetime, got {type_name(value)}")
    try:
        to_iso(value)
    except (OverflowError, ValueError, OSError) as exc:
        raise ValidationError(f"{field} is outside the representable datetime range") from exc


_RELATIVE_TIME = re.compile(r"(0*[1-9][0-9]*)([mhdw])")
_RELATIVE_MINUTES = {"m": 1, "h": 60, "d": 1440, "w": 10080}


def is_relative_time(value: object) -> bool:
    """Report whether a time argument is relative text such as 7d, read against now.

    @param value (object): the time argument.
    @return (bool): True for relative text.
    """
    return isinstance(value, str) and _RELATIVE_TIME.fullmatch(value) is not None


def parse_interval(value: object, field: str) -> int:
    """Read an interval written like a relative time, from 1m to 2w, such as 30m, 6h, or 1d, as seconds.

    @param value (object): the interval text.
    @param field (str): the parameter name, for the error.
    @return (int): the seconds.
    """
    match = _RELATIVE_TIME.fullmatch(value) if isinstance(value, str) else None
    minutes = 0 if match is None else int(match[1]) * _RELATIVE_MINUTES[match[2]]
    if not 0 < minutes <= _RELATIVE_MINUTES["w"] * 2:
        raise ValidationError(
            f"invalid {field}: {value!r} is not an interval from 1m to 2w such as 30m, 6h, or 1d", field=field
        )
    return minutes * 60


def parse_time(value: object, field: str, at: datetime | None = None, *, relative: bool = True) -> datetime | None:
    """Accept a datetime, a date (midnight UTC), ISO 8601 text in the grammar of _parse_iso (a Z or an offset is
    honored, none is UTC), or a relative time: a positive whole number of minutes (m), hours (h), days (d), or weeks
    (w) before now, such as 7d.

    @param value (object): a datetime, a date, ISO 8601 or relative text, or None.
    @param field (str): the parameter name, for the error.
    @param at (datetime | None): the now a relative time counts back from, or None for the current UTC time.
    @param relative (bool): accept the relative form; False reads ISO 8601 only.
    @return (datetime | None): the datetime, the parsed timezone-aware time, or None.
    """
    if isinstance(value, date) and not isinstance(value, datetime):
        return datetime(value.year, value.month, value.day, tzinfo=timezone.utc)
    if not isinstance(value, str):
        _require_datetime(field, value)
        return cast("datetime | None", value)
    match = _RELATIVE_TIME.fullmatch(value) if relative else None
    if match is not None:
        try:
            parsed = (now() if at is None else at) - timedelta(minutes=int(match[1]) * _RELATIVE_MINUTES[match[2]])
        except (OverflowError, ValueError) as exc:
            raise ValidationError(f"{field} is outside the representable datetime range") from exc
        _require_datetime(field, parsed)
        return parsed
    try:
        parsed = _parse_iso(value)
    except ValueError as exc:
        raise ValidationError(f"invalid {field}: {value!r} {time_problem(value, relative)}", field=field) from exc
    _require_datetime(field, parsed)
    return parsed


def _validate_own_id(kind: str, oid: str | None) -> None:
    """Validate a caller-chosen relation, preference, or decision id, which must carry its own kind as prefix.

    @param kind (str): the object kind and required id prefix.
    @param oid (str | None): the id, or None to skip the check.
    @return (None): nothing; raises ValidationError on a bad id.
    """
    if oid is None:
        return
    if not isinstance(oid, str):
        raise ValidationError(f"{kind} id must be a string, got {type_name(oid)}", field="id")
    if not oid:
        raise ValidationError(f"{kind} id cannot be empty", field="id")
    if _has_control(oid):
        raise ValidationError(f"{kind} id cannot contain control or surrogate characters", field="id")
    _require_id_size(kind, oid)
    prefix = lower(oid.split(":", 1)[0]) if ":" in oid else ""
    if prefix != kind:
        raise ValidationError(f"{kind} id must start with '{kind}:', got {oid!r}", field="id")
    if not oid.split(":", 1)[1].strip():
        raise ValidationError(f"{kind} id must have a non-empty name after '{kind}:', got {oid!r}", field="id")


_STANCES = frozenset(get_args(Stance))
_STATUSES = frozenset(get_args(Status))


def require_changes(changes: dict[str, Any]) -> dict[str, Any]:
    """Reject an update that names no field to change.

    @param changes (dict[str, Any]): the fields the update sets or clears.
    @return (dict[str, Any]): the same fields.
    """
    if not changes:
        raise ValidationError("nothing to update; pass at least one field to change")
    return changes


def _require_clear(method: str, clear: Iterable[str], allowed: tuple[str, ...], given: Mapping[str, Any]) -> set[str]:
    """Validate the fields an update clears: each must be clearable and not also given a value.

    @param method (str): the update method, for the error.
    @param clear (Iterable[str]): the field names to clear.
    @param allowed (tuple[str, ...]): the fields this update can clear.
    @param given (Mapping[str, Any]): the values the update sets, by field.
    @return (set[str]): the fields to clear.
    """
    _require_list("clear", clear)
    for key in clear:
        if key not in allowed:
            raise ValidationError(f"{method} cannot clear {key!r}; clearable fields: {', '.join(allowed)}")
        if given.get(key) is not None:
            raise ValidationError(f"{method} cannot both set and clear {key!r}")
    return set(clear)


def _require_choice(field: str, value: object, choices: frozenset[str], *, attach: bool = False) -> None:
    """Validate a value is one of the allowed strings.

    @param field (str): the field name for the error message.
    @param value (object): the value to check.
    @param choices (frozenset[str]): the allowed values.
    @param attach (bool): name the last word of field as the argument at fault on the error.
    @return (None): nothing; raises ValidationError on any other value.
    """
    if not isinstance(value, str) or value not in choices:
        raise ValidationError(
            f"{field} must be one of {sorted(choices)}, got {value!r}",
            field=field.rsplit(" ", 1)[-1] if attach else None,
        )


def _require_list(name: str, value: object) -> None:
    """Validate a value is a list of strings, not a bare string or a list with non-strings.

    @param name (str): the field name for the error message.
    @param value (object): the value to check.
    @return (None): nothing; raises ValidationError when not a list of strings.
    """
    if isinstance(value, str) or not isinstance(value, list | tuple):
        raise ValidationError(f"{name} must be a list of strings, got {type_name(value)}")
    for item in value:
        if not isinstance(item, str):
            raise ValidationError(f"{name} must be a list of strings, got a {type_name(item)} element")
        if _has_control(item):
            raise ValidationError(f"{name} elements cannot contain control or surrogate characters")


def _require_mapping(name: str, value: object, *, safe_ints: bool = True) -> None:
    """Validate a value is a mapping.

    @param name (str): the field name for the error message.
    @param value (object): the value to check.
    @param safe_ints (bool): reject integers outside +/-(2**53 - 1).
    @return (None): nothing; raises ValidationError when not a mapping.
    """
    if not isinstance(value, Mapping):
        raise ValidationError(f"{name} must be a mapping, got {type_name(value)}")
    for key in value:
        if not isinstance(key, str):
            raise ValidationError(f"{name} keys must be strings, got a {type_name(key)} key")
    if name in {"properties", "set_properties", "external_ids"}:
        _ids._reject_proto_keys(value)
    _ids._require_clean_json(name, value, safe_ints=safe_ints)


OUTPUT_WHOLE_FLOAT_LIMIT = 1e16


def _whole_floats_as_ints(value: object, *, limit: float = _ids.MAX_SAFE_INTEGER + 1) -> object:
    """Turn each whole float under limit in magnitude, other than -0.0, into an int, as TypeScript renders it.

    The default limit keeps the safe-integer bound storage round-trips at. Output serialisation passes
    OUTPUT_WHOLE_FLOAT_LIMIT instead, so a whole double prints without a fraction exactly when the
    TypeScript serializer does (pyNum: abs(x) < 1e16).

    @param value (object): a JSON-like value, searched through mappings, lists, and tuples.
    @param limit (float): the exclusive magnitude bound below which a whole float becomes an int.
    @return (object): the value with those floats as ints.
    """
    if type(value) in _JSON_ATOMS:
        return value
    if isinstance(value, float):
        whole = value.is_integer() and abs(value) < limit and not (value == 0 and math.copysign(1, value) < 0)
        return int(value) if whole else value
    if isinstance(value, Mapping):
        return {k: _whole_floats_as_ints(v, limit=limit) for k, v in value.items()}
    if isinstance(value, list | tuple):
        return [_whole_floats_as_ints(v, limit=limit) for v in value]
    return value


def _plain_json(value: object) -> bool:
    """Tell whether a clean JSON value is a string, integer, boolean, null, or a list of those, which always serialize.

    @param value (object): the value.
    @return (bool): True for such a value.
    """
    return type(value) in _JSON_ATOMS or (type(value) is list and all(type(item) in _JSON_ATOMS for item in value))


def _require_json_mapping(
    name: str, value: Mapping[str, Any] | None, *, safe_ints: bool = True
) -> dict[str, Any] | None:
    """Validate an optional mapping has string keys and JSON-serializable values, up front, and return it to store.

    Callers that supersede a version before encoding must reject a non-serializable value here,
    before the supersede write, or a mid-write encode failure leaves no current version.

    @param name (str): the field name for the error message.
    @param value (Mapping[str, Any] | None): the value to check, or None.
    @param safe_ints (bool): reject integers outside +/-(2**53 - 1); stored values must round-trip in TypeScript.
    @return (dict[str, Any] | None): the mapping with whole-number floats as ints, as TypeScript stores them, or
        None for None; raises ValidationError when not a JSON string-keyed mapping or a key is blank.
    """
    if value is None:
        return None
    if type(value) is dict and not value:
        return {}
    _require_mapping(name, value, safe_ints=safe_ints)
    if any(not key.strip() for key in value):
        raise ValidationError(f"{name} keys cannot be empty or whitespace")
    if not all(map(_plain_json, value.values())):
        _dumps(dict(value))
    return cast(dict[str, Any], _whole_floats_as_ints(value))


def _json_copy(value: Any) -> Any:
    """Copy a value as a round trip through its stored JSON text returns it, without writing the text for plain values.

    @param value (Any): the value.
    @return (Any): the copy, with tuples as lists and keys sorted; raises ValidationError when it has no JSON form.
    """
    kind = type(value)
    if kind in _JSON_ATOMS or (kind is float and math.isfinite(value)):
        return value
    if kind is dict and all(type(key) is str for key in value):
        return {key: _json_copy(value[key]) for key in sorted(value)}
    if kind is list or kind is tuple:
        return [_json_copy(item) for item in value]
    return _loads(_dumps(value), None)


def _canon_props(props: Mapping[str, Any] | None) -> dict[str, Any]:
    """Canonicalize a caller property mapping to the JSON-native form that storage round-trips to.

    A tuple the caller passes is stored and read back as a list, so comparing the raw caller value
    against the decoded current value spuriously reports a change; round-tripping both sides through
    the JSON codec makes the idempotency check see equal values.

    @param props (Mapping[str, Any] | None): caller-supplied properties, possibly holding tuples.
    @return (dict[str, Any]): the mapping with values coerced to their stored JSON-native form.
    """
    if not props:
        return {}
    return _json_copy(dict(props))


def _json_equal(left: object, right: object) -> bool:
    """Compare stored JSON values, keeping booleans distinct from numbers at every depth.

    @param left (object): the first JSON value.
    @param right (object): the second JSON value.
    @return (bool): whether the two values are equal.
    """
    if left is right:
        return True
    if isinstance(left, dict):
        return (
            isinstance(right, dict)
            and left.keys() == right.keys()
            and all(_json_equal(v, right[k]) for k, v in left.items())
        )
    if isinstance(left, list):
        return (
            isinstance(right, list)
            and len(left) == len(right)
            and all(_json_equal(a, b) for a, b in zip(left, right, strict=True))
        )
    return isinstance(left, bool) == isinstance(right, bool) and left == right


def _overlay_props(base: Mapping[str, Any] | None, values: Mapping[str, Any] | None) -> dict[str, Any]:
    """Overlay stored property values, including explicit nulls from an export.

    @param base (Mapping[str, Any] | None): the existing properties, or None for a new entity.
    @param values (Mapping[str, Any] | None): the supplied properties.
    @return (dict[str, Any]): the combined properties in their stored form.
    """
    return {**(base or {}), **_canon_props(values)}


def _merge_props(
    base: Mapping[str, Any] | None, changes: Mapping[str, Any] | None, removed: Iterable[str] = ()
) -> dict[str, Any]:
    """Apply property changes over stored properties, where a None value removes its key.

    @param base (Mapping[str, Any] | None): the stored properties, or None for a new object.
    @param changes (Mapping[str, Any] | None): the caller's properties; None values clear keys.
    @param removed (Iterable[str]): further keys to drop.
    @return (dict[str, Any]): the merged properties, with no None-valued key from the changes.
    """
    merged = _overlay_props(base, changes)
    for key in [*(k for k, v in (changes or {}).items() if v is None), *removed]:
        merged.pop(key, None)
    return merged


def _require_str_mapping(name: str, value: Mapping[str, str]) -> None:
    """Validate a value is a mapping of nonblank strings to nonblank strings.

    @param name (str): the field name for the error message.
    @param value (Mapping[str, str]): the value to check.
    @return (None): nothing; raises ValidationError when not a string-to-string mapping or a key or value is blank.
    """
    _require_mapping(name, value)
    for key, item in value.items():
        if not key.strip():
            raise ValidationError(f"{name} keys cannot be empty or whitespace", field=name)
        if not isinstance(item, str):
            raise ValidationError(f"{name} must map strings to strings")
        if not item.strip():
            raise ValidationError(f"{name} values cannot be empty or whitespace", field=name)


def _require_clean_evidence(ev: EvidenceInput) -> None:
    """Validate one evidence input at the ops tier, since the pydantic model tier is bypassable by mutation.

    @param ev (EvidenceInput): the evidence to validate.
    @return (None): nothing; raises ValidationError on a bad source id, quote, confidence, or offsets.
    """
    if not isinstance(ev, EvidenceInput):
        raise ValidationError(f"evidence must be EvidenceInput objects, got a {type_name(ev)}")
    _require_text("evidence source_id", ev.source_id)
    _require_optional_text("evidence chunk_id", ev.chunk_id)
    if ev.quote is not None:
        if not isinstance(ev.quote, str):
            raise ValidationError(f"evidence quote must be a string, got {type_name(ev.quote)}")
        if _unstorable(ev.quote):
            raise ValidationError("evidence quote cannot contain NUL or unpaired surrogate characters")
    if ev.confidence is not None:
        _ids._require_unit("evidence confidence", ev.confidence, finite=True)
    for name, offset in (("evidence start_offset", ev.start_offset), ("evidence end_offset", ev.end_offset)):
        if offset is None:
            continue
        _require_int(name, offset)
        if offset < 0:
            raise ValidationError(f"{name} cannot be negative, got {offset}")
    if ev.start_offset is not None and ev.end_offset is not None and ev.start_offset > ev.end_offset:
        raise ValidationError(f"evidence start_offset {ev.start_offset} is greater than end_offset {ev.end_offset}")


def evidence_from_inputs(
    inputs: list[EvidenceInput] | tuple[EvidenceInput, ...],
    *,
    source_id: str | None = None,
    source_version: str | None = None,
    checked: bool = False,
) -> list[Evidence]:
    """Turn caller-supplied EvidenceInput, or plain mappings of its fields, into stored Evidence.

    @param inputs (list[EvidenceInput] | tuple[EvidenceInput, ...]): evidence to convert.
    @param source_id (str | None): the source being inserted; only evidence citing it takes source_version.
    @param source_version (str | None): the inserted source's version; other evidence gets "<source_id>:manual".
    @param checked (bool): validate_facts already checked the evidence.
    @return (list[Evidence]): the stored evidence.
    """
    if not isinstance(inputs, list | tuple):
        raise ValidationError(f"evidence must be a list of Evidence objects, got {type_name(inputs)}")
    out: list[Evidence] = []
    for ev in inputs:
        if isinstance(ev, Mapping):
            ev = as_input(EvidenceInput, ev, "evidence")
        if not isinstance(ev, EvidenceInput):
            raise ValidationError(
                f"evidence must be EvidenceInput objects (selfgraph.EvidenceInput(...)), got a {type_name(ev)}"
            )
        if not checked:
            _require_clean_evidence(ev)
        sv = source_version if source_version and ev.source_id == source_id else f"{ev.source_id}:manual"
        out.append(
            Evidence(
                source_id=ev.source_id,
                source_version=sv,
                chunk_id=ev.chunk_id,
                quote=ev.quote,
                start_offset=ev.start_offset,
                end_offset=ev.end_offset,
                confidence=ev.confidence,
                alignment=ev.alignment,
            )
        )
    return out


def relation_evidence(
    inputs: list[EvidenceInput], base: list[Evidence], *, source_id: str | None, source_version: str | None
) -> list[Evidence]:
    """The evidence a validated relation records: its own, plus the source-level one unless it cites that version.

    @param inputs (list[EvidenceInput]): the relation's explicit evidence.
    @param base (list[Evidence]): the insert's source-level evidence, empty without a source.
    @param source_id (str | None): the inserted source, if any.
    @param source_version (str | None): the inserted source's version, if any.
    @return (list[Evidence]): the evidence to record for the relation.
    """
    own = evidence_from_inputs(inputs, source_id=source_id, source_version=source_version, checked=True)
    cited = source_version is not None and any(ev.source_version == source_version for ev in own)
    return own if cited else [*base, *own]


def _clean_text(value: _T) -> _T:
    return cast(_T, _ids.clean_name(value)) if isinstance(value, str) else value


def entity_type_key(etype: str, canonical: Callable[[str], str] | None = None) -> str:
    """The key entity type filters compare on: the cleaned type, through canonical when given, case-folded.

    @param etype (str): the entity type.
    @param canonical (Callable[[str], str] | None): maps a type to its schema type name, or None for no schema.
    @return (str): the comparison key.
    """
    etype = _clean_text(etype)
    return casefold(canonical(etype) if canonical is not None else etype)


def unique_by_id(items: Iterable[Any]) -> list[Any]:
    """Keep one item per id: the last write wins, at the position the id first appeared.

    @param items (Iterable[Any]): models with an id.
    @return (list[Any]): the deduplicated items.
    """
    return list({item.id: item for item in items}.values())


def stamp_outcomes(records: Iterable[Any], since: datetime) -> dict[str, int]:
    """Mark each written record created, updated, or unchanged by whether this write, begun at since, stamped it.

    @param records (Iterable[Any]): entities, relations, preferences, and decisions; anything else, and a record whose
        outcome its write already set, is left alone.
    @param since (datetime): the time the write began, before it stamped anything.
    @return (dict[str, int]): how many records got each outcome.
    """
    counts: dict[str, int] = {"created": 0, "updated": 0, "unchanged": 0}
    for record in records:
        if not isinstance(record, Entity | Relation | Preference | DecisionTrace):
            continue
        stamps = (getattr(record, "updated_at", None), getattr(record, "invalidated_known_at", None))
        if record.outcome is None:
            if aware(record.created_at) >= since:
                record.outcome = "created" if getattr(record, "revision", 1) == 1 else "updated"
            elif any(aware(t) >= since for t in stamps if t is not None):
                record.outcome = "updated"
            else:
                record.outcome = "unchanged"
        counts[record.outcome] += 1
    return counts


def insert_outcomes(result: InsertResult, had: list[str], since: datetime) -> InsertResult:
    """Stamp an insert's records with their outcomes, and the insert with its status and the counts of each.

    @param result (InsertResult): the insert's result.
    @param had (list[str]): the source's current versions before the insert, empty for none or no source.
    @param since (datetime): the time the insert began, before it stamped anything.
    @return (InsertResult): the result with status and outcomes.
    """
    kinds = ("entities", "relations", "preferences", "decisions")
    outcomes = {kind: stamp_outcomes(getattr(result, kind), since) for kind in kinds}
    moved = bool(result.merges) or (result.source_diff is not None and bool(result.source_diff.retired))
    changed = moved or any(c["created"] + c["updated"] for c in outcomes.values())
    new = not moved and all(c["updated"] + c["unchanged"] == 0 for c in outcomes.values())
    if result.source_id is not None and not had:
        status = "created"
    elif not changed and (result.source_id is None or result.source_version in had):
        status = "unchanged"
    else:
        status = "created" if result.source_id is None and new else "updated"
    return result.model_copy(update={"status": status, "outcomes": outcomes})


def _dedup_list(items: Iterable[str]) -> list[str]:
    return list(dict.fromkeys(items))


def _alias_list(name: str, items: Iterable[str]) -> list[str]:
    """Dedup an entity's aliases after cleaning each like a name, dropping blank ones and any equal to the name.

    Of aliases that differ only in case one is kept, the first with a capital if any, since an all-lowercase alias
    cannot trigger a merge.

    @param name (str): the entity name.
    @param items (Iterable[str]): the aliases.
    @return (list[str]): the trimmed, NFC-normalized aliases, order preserved, without duplicates, blanks, case
        variants, or the name itself ignoring case.
    """
    own = casefold(_clean_text(name))
    picked: dict[Any, Any] = {}
    for a in _dedup_list(_clean_text(a) for a in items):
        key = casefold(a) if isinstance(a, str) else a
        if key not in picked or (picked[key] == lower(picked[key]) and a != lower(a)):
            picked[key] = a
    return [a for a in picked.values() if not isinstance(a, str) or (a and casefold(a) != own)]


async def _paged(fetch: Callable[..., Any], page: int = _PAGE) -> list:
    """Call a skip/limit list function page by page until it runs dry.

    @param fetch (Callable[..., Awaitable[list]]): the list call, given skip and limit as keywords.
    @param page (int): the rows to read in the first call; see _pages.
    @return (list): every row read, in store order.
    """
    return [row async for rows in _pages(fetch, page) for row in rows]


async def _pages(fetch: Callable[..., Any], page: int = _PAGE) -> AsyncIterator[list]:
    """Yield the pages of a skip/limit list function, each twice as long as the last up to _MAX_PAGE.

    A store sorts every match again for each page, so growing pages keep a long read from repeating that sort for
    every few hundred rows. Only a page shorter than the first ends the read, as a server may cap a longer one.

    @param fetch (Callable[..., Awaitable[list]]): the list call, given skip and limit as keywords.
    @param page (int): the rows to read in the first call.
    @return (AsyncIterator[list]): each non-empty page, in store order.
    """
    skip = 0
    limit = page
    while True:
        rows = await fetch(skip=skip, limit=limit)
        if rows:
            yield rows
        if len(rows) < page:
            return
        skip += len(rows)
        limit = max(page, min(limit * 2, _MAX_PAGE))


async def _keyset(fetch: Callable[[str | None, int], Awaitable[list]], page: int = _PAGE) -> AsyncIterator[list]:
    """Yield the pages of an id-ordered read, each resuming after the last id read, until it runs dry.

    @param fetch (Callable[[str | None, int], Awaitable[list]]): the read, given the id to resume after (None to
        start) and the page size; it returns node property maps or models with an id, in id order.
    @param page (int): the rows to read per call.
    @return (AsyncIterator[list]): each non-empty page, in id order.
    """
    after: str | None = None
    while True:
        rows = await fetch(after, page)
        if rows:
            yield rows
        if len(rows) < page:
            return
        last = rows[-1]
        after = last["id"] if isinstance(last, dict) else last.id


async def scan_nodes(runner: GraphPrimitives, ns: str, label: str, page: int = _PAGE) -> AsyncIterator[list[dict]]:
    """Yield every node of one label in id-ordered pages, from one store read when the store has iter_nodes.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param label (str): node label.
    @param page (int): the most rows per page.
    @return (AsyncIterator[list[dict]]): each non-empty page of node properties, in id order.
    """
    stream = getattr(runner, "iter_nodes", None)
    if stream is not None:
        pages = stream(ns, label, page=page)
    else:
        pages = _keyset(lambda after, limit: runner.match_nodes(ns, label, id_gt=after, limit=limit), page=page)
    async for rows in pages:
        yield rows


def _batches(items: list, size: int = _BATCH) -> list[list]:
    """Split a list into consecutive batches of at most size items.

    @param items (list): the items to split.
    @param size (int): the largest batch.
    @return (list[list]): the batches, in order.
    """
    return [items[i : i + size] for i in range(0, len(items), size)]


async def _nodes_where(
    runner: GraphPrimitives, ns: str, label: str, key: str, values: list, *, equals: dict | None = None
) -> list[dict]:
    """Read every node of one label whose property is one of some values, a batch of values per paged query.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param label (str): node label.
    @param key (str): the property.
    @param values (list): the accepted values.
    @param equals (dict | None): exact property matches every node must also have.
    @return (list[dict]): the node property maps.
    """
    rows: list[dict] = []
    for batch in _batches(values):
        rows += await _paged(partial(runner.match_nodes, ns, label, equals=equals, any_of={key: batch}), page=_BATCH)
    return rows


async def _nodes_by_id(runner: GraphPrimitives, ns: str, label: str, ids: list[str]) -> dict[str, dict]:
    """Fetch the stored properties of many nodes of one label by id, a batch per query.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param label (str): node label.
    @param ids (list[str]): the node ids.
    @return (dict[str, dict]): each found node's properties by id.
    """
    found: dict[str, dict] = {}
    for batch in _batches(ids):
        for props in await runner.match_nodes(ns, label, any_of={"id": batch}, limit=len(batch)):
            found[props["id"]] = props
    return found


async def _existing(runner: GraphPrimitives, ns: str, label: str, ids: Iterable[str]) -> set[str]:
    """Tell which of many ids are stored nodes of one label, a batch per query.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param label (str): node label.
    @param ids (Iterable[str]): the candidate ids.
    @return (set[str]): the stored ones.
    """
    probe, wanted = getattr(runner, "nodes_exist", None), _dedup_list(ids)
    if probe is None:
        return set(await _nodes_by_id(runner, ns, label, wanted))
    return {eid for batch in _batches(wanted, _EXISTS_BATCH) for eid in await probe(ns, label, batch)}


async def _evidence_versions(runner: GraphPrimitives, ns: str, rows: list[dict]) -> dict[str, dict]:
    """Fetch the stored source versions that some evidence records came from.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rows (list[dict]): evidence records.
    @return (dict[str, dict]): each stored version by id; hand-added evidence has none.
    """
    versions = _dedup_list(row["source_version"] for row in rows if row.get("source_version"))
    return await _nodes_by_id(runner, ns, L_SOURCE_VERSION, versions)


async def _live_sources(
    runner: GraphPrimitives, ns: str, rows: list[dict], overrides: Mapping[str, dict] | None = None
) -> dict[str, set[str]]:
    """Group the distinct sources of some evidence records by target, leaving out records from replaced versions.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rows (list[dict]): evidence records.
    @param overrides (Mapping[str, dict] | None): unwritten source version rows keyed by id.
    @return (dict[str, set[str]]): each target's sources.
    """
    versions = await _evidence_versions(runner, ns, rows)
    if overrides:
        versions = {**versions, **overrides}
    out: dict[str, set[str]] = {}
    for row in rows:
        if not is_hand(row) and not versions.get(row.get("source_version") or "", {}).get("replaced_by"):
            out.setdefault(row["target_id"], set()).add(row["source_id"])
    return out


async def _relation_source_count(
    runner: GraphPrimitives,
    ns: str,
    rel: Relation,
    counts: dict[str, int] | None = None,
    overrides: Mapping[str, dict] | None = None,
) -> int:
    """Use the planned count or the current relation's count, recounting a retired relation from its evidence.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rel (Relation): the stored relation.
    @param counts (dict[str, int] | None): planned counts, consumed once per id.
    @param overrides (Mapping[str, dict] | None): pending source version rows keyed by id.
    @return (int): the number of current sources.
    """
    if counts is not None and rel.id in counts:
        return counts.pop(rel.id)
    if rel.is_current:
        return rel.source_count
    evidence = await _nodes_where(runner, ns, L_EVIDENCE, "target_id", [rel.id])
    live = await _live_sources(runner, ns, evidence, overrides)
    return len(live.get(rel.id, ()))


async def refresh_revived_counts(
    runner: GraphPrimitives, ns: str, before: dict | None, relations: list[Relation], entities: list[Entity]
) -> None:
    """Copy the stored counts into the insert result when a replaced version was saved again or a backfill replaced one.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param before (dict | None): the source version before this insert, or as a backfill leaves it.
    @param relations (list[Relation]): the relations returned by this insert.
    @param entities (list[Entity]): the entities returned by this insert.
    @return (None): nothing.
    """
    if not before or not before.get("replaced_by"):
        return
    for rel in relations:
        current = await get_relation_current(runner, ns, rel.id)
        if current is not None and current.revision == rel.revision:
            rel.source_count = current.source_count
    stored = await _nodes_by_id(runner, ns, L_ENTITY, [e.id for e in entities])
    for entity in entities:
        entity.source_count = stored.get(entity.id, {}).get("source_count") or 0


async def _write_source_counts(runner: GraphPrimitives, ns: str, counts: Mapping[str, int]) -> None:
    """Store each entity's and current relation's source count where it differs from the stored one.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param counts (Mapping[str, int]): the source count of each entity or relation id.
    @return (None): nothing.
    """
    await _drop_witnesses(runner, ns, list(counts))
    entities = await _nodes_by_id(runner, ns, L_ENTITY, list(counts))
    by_type: dict[str, list[tuple[str, dict]]] = {}
    for eid, props in entities.items():
        if props.get("source_count") != counts[eid]:
            by_type.setdefault(props["type"], []).append((eid, {**props, "source_count": counts[eid]}))
    for etype, rows in by_type.items():
        await runner.upsert_nodes(ns, L_ENTITY, rows, extra_label=etype)
    rids = [rid for rid in counts if rid not in entities]
    by_id = getattr(runner, "edge_versions", None)
    current: dict[str, dict] = {}
    for batch in _batches(rids, _RELATION_ID_BATCH):
        rows = None if by_id is None else await by_id(ns, L_ENTITY, L_ENTITY, batch)
        if rows is None:
            for rid in batch:
                edge = await runner.get_current_edge(ns, rid)
                if edge is not None:
                    current[rid] = edge
            continue
        for edge in rows:
            if edge["props"].get("is_current") and _is_relation_type(edge["type"]):
                current.setdefault(edge["props"]["id"], edge)
    changed = [
        (edge["type"], edge["from_id"], edge["to_id"], {**edge["props"], "source_count": counts[rid]})
        for rid, edge in current.items()
        if _is_relation_type(edge["type"]) and edge["props"].get("source_count") != counts[rid]
    ]
    if changed:
        await _precheck_edges(runner, ns, L_ENTITY, L_ENTITY, changed)
        await runner.create_edges(ns, L_ENTITY, L_ENTITY, changed)


async def recount_sources(runner: GraphPrimitives, ns: str, targets: list[str]) -> dict[str, int]:
    """Count the live sources of entities and relations from their stored evidence, and store what changed.

    A retired relation keeps the count it was retired with.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param targets (list[str]): the entity and relation ids.
    @return (dict[str, int]): the live source count of each id.
    """
    live = await _live_sources(runner, ns, await _nodes_where(runner, ns, L_EVIDENCE, "target_id", targets))
    counts = {target: len(live.get(target, ())) for target in targets}
    await _write_source_counts(runner, ns, counts)
    return counts


DIRECT = ""
HAND = Evidence(source_id="", source_version=":manual")
ENDED = Evidence(source_id="", source_version=":ended")
KEPT = Evidence(source_id="", source_version=":kept")
EDITED = Evidence(source_id="", source_version=":edited")


def is_hand(row: Mapping[str, Any]) -> bool:
    """Whether a stored evidence row names no source: HAND for a target also written without one, ENDED once
    relations.end ended what the hand write stated, which keeps the relation only until that end, KEPT for an
    entity that erase_source kept only because a fact references it, which nobody wrote by hand, or EDITED for the
    values a hand update gave a preference or decision that only sources state, which does not keep it once they go.

    HAND and ENDED are stored only on an entity or relation that has other evidence too: one with no evidence at all
    was written by hand. No read lists any of them, and they count as no source.

    @param row (Mapping[str, Any]): the stored evidence row.
    @return (bool): True for a record that names no source.
    """
    return row.get("source_version") in {record.source_version for record in (HAND, ENDED, KEPT, EDITED)}


def hand_stands(row: Mapping[str, Any], at: datetime | None = None) -> bool:
    """Whether the record of a hand write still states its fact: HAND does, and ENDED until the end it was given.

    @param row (Mapping[str, Any]): a stored evidence row that is_hand accepts.
    @param at (datetime | None): the time to judge it at, or None for now.
    @return (bool): True while it states the fact.
    """
    end = from_iso(row.get("ended_at"))
    return row["source_version"] == HAND.source_version or (end is not None and end > (at or now()))


def _hand_id(target: str, record: Evidence = HAND) -> str:
    return _ids.evidence_id(target, record.source_id, record.source_version, None, None, None, None)


def _hand_record(props: Mapping[str, Any]) -> Evidence:
    """The record of the hand write a stored version shows: ENDED for one relations.end retired, else HAND.

    @param props (Mapping[str, Any]): the stored entity or relation version.
    @return (Evidence): the record.
    """
    return ENDED if props.get("invalidated_at") and not props.get("invalidated_by") else HAND


def hand_row(properties: Mapping[str, Any], aliases: Iterable[str] = ()) -> dict[str, Any]:
    """An evidence row, with no id, for the hand write that a target with no evidence implies.

    @param properties (Mapping[str, Any]): the target's properties.
    @param aliases (Iterable[str]): an entity's aliases and name.
    @return (dict[str, Any]): the row.
    """
    return {**HAND.model_dump(), **_values_props(stated_values(properties, aliases))}


def _hand_values(props: Mapping[str, Any]) -> dict[str, Any]:
    """The property values and aliases a hand write gave, read from what the entity or relation it wrote stores.

    @param props (Mapping[str, Any]): the stored entity or relation version.
    @return (dict[str, Any]): the values, as stated_values gives them.
    """
    names = [*(props.get("aliases") or []), props["name"]] if "name" in props else []
    return stated_values(_stored_json(props, "properties_json", {}, dict), names)


async def edit_hand(runner: GraphPrimitives, ns: str, edits: Mapping[str, Mapping[str, Any]]) -> None:
    """Apply hand updates to the values the record of a hand write keeps, for the targets that have one.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param edits (Mapping[str, Mapping[str, Any]]): by target id, the properties and aliases set, and those removed
        under remove_properties and remove_aliases.
    @return (None): nothing.
    """
    rows = await _nodes_by_id(runner, ns, L_EVIDENCE, [_hand_id(t, record) for t in edits for record in (HAND, ENDED)])
    changed = []
    for evid, row in rows.items():
        edit, had = edits[row["target_id"]], evidence_values(row)
        dropped = set(edit.get("remove_aliases") or ())
        props, removed = edit.get("properties"), edit.get("remove_properties") or ()
        values = _add_values(had, stated_values(props, edit.get("aliases") or ()))
        values["properties"] = _merge_props(values.get("properties"), props, removed)
        values["aliases"] = [a for a in values.get("aliases", []) if a not in dropped]
        values = {k: v for k, v in values.items() if v}
        if not _json_equal(values, had):
            changed.append((evid, {**row, "values_json": _dumps(values)}))
    if changed:
        await runner.upsert_nodes(ns, L_EVIDENCE, changed)


async def rename_stated(runner: GraphPrimitives, ns: str, targets: list[str], old: str, new: str) -> None:
    """Give each evidence record of some entities its own value of a renamed property under the new key.

    A source's record keeps the old key too, so erase still finds what the source wrote in earlier property sets.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param targets (list[str]): the entity ids.
    @param old (str): the key renamed.
    @param new (str): the new key, which takes the place of a value the record still holds for it.
    @return (None): nothing.
    """
    changed = []
    for row in await _nodes_where(runner, ns, L_EVIDENCE, "target_id", targets):
        values = evidence_values(row)
        if old in values.get("properties", {}):
            again = values.get("again", {})
            moved = {"properties": {new: values["properties"][old]}, "again": {new: again[old]} if old in again else {}}
            values = _add_values(values, moved)
            if is_hand(row):
                del values["properties"][old]
            changed.append((row["id"], {**row, "values_json": _dumps(values)}))
    for batch in _batches(changed):
        await runner.upsert_nodes(ns, L_EVIDENCE, batch)


async def stored_embeddings(
    runner: GraphPrimitives, ns: str, keys: Mapping[str, str], size: int
) -> dict[str, list[float]]:
    """Read the stored vectors of entities whose embedded text and model are unchanged and whose length matches.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param keys (Mapping[str, str]): entity id to the embedding key of its current text.
    @param size (int): the query vector's length.
    @return (dict[str, list[float]]): entity id to its stored vector, for the entities that have a usable one.
    """
    rows = await _nodes_by_id(runner, ns, L_EMBEDDING, [_ids.embedding_id(eid) for eid in keys])
    found = {eid: rows.get(_ids.embedding_id(eid), {}) for eid in keys}
    return {
        eid: list(row["vector"])
        for eid, row in found.items()
        if row.get("key") == keys[eid] and isinstance(row.get("vector"), list) and len(row["vector"]) == size
    }


async def store_embeddings(runner: GraphPrimitives, ns: str, vectors: Mapping[str, tuple[str, list[float]]]) -> None:
    """Store entity vectors with their embedding keys; a store that refuses the write keeps none of them.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param vectors (Mapping[str, tuple[str, list[float]]]): entity id to its embedding key and vector.
    @return (None): nothing.
    """
    ids = {eid: _ids.embedding_id(eid) for eid in vectors}
    rows = [
        (ids[eid], {"id": ids[eid], "entity_id": eid, "key": key, "vector": [float(x) for x in vector]})
        for eid, (key, vector) in vectors.items()
    ]
    try:
        for batch in _batches(rows):
            await runner.upsert_nodes(ns, L_EMBEDDING, batch)
    except StoreError:
        return


async def delete_entity_nodes(runner: GraphPrimitives, ns: str, eids: list[str]) -> None:
    """Delete entity nodes and their stored embedding vectors.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eids (list[str]): entity ids.
    @return (None): nothing.
    """
    await runner.delete_nodes(ns, L_EMBEDDING, [_ids.embedding_id(eid) for eid in eids])
    await runner.delete_nodes(ns, L_ENTITY, eids)


def evidence_via(props: dict[str, Any]) -> list[str]:
    """The statements that wrote one stored evidence row, as recorded in its via property.

    Each entry is DIRECT for a statement no merge rewrote, or the space-separated, sorted ids of the merges whose
    rewrite carried the statement onto the row's target. A row written before via was recorded counts as direct.

    @param props (dict[str, Any]): the stored evidence row.
    @return (list[str]): the row's statements.
    """
    return list(props.get("via") or [DIRECT])


def stated_values(properties: Mapping[str, Any] | None = None, aliases: Iterable[str] = ()) -> dict[str, Any]:
    """The property values and aliases one statement gave a target, as its evidence record keeps them.

    @param properties (Mapping[str, Any] | None): the properties stated; a None value clears a key and is left out.
    @param aliases (Iterable[str]): the aliases and surface names stated.
    @return (dict[str, Any]): properties and aliases, each left out when empty.
    """
    kept = _canon_props({k: v for k, v in (properties or {}).items() if v is not None})
    return _add_values({}, {"properties": kept, "aliases": list(aliases)})


def _add_values(held: Mapping[str, Any], more: Mapping[str, Any], at: str | None = None) -> dict[str, Any]:
    """Add one statement's values to those an evidence record holds, a later property value winning. The values of a
    preference are all kept, oldest first, a repeated one only when the preference was written since.

    A value that lost to a later one is kept under earlier, since the target's history still holds it, and ended has
    when each was stated, None for the record's first, and when it lost, or None. again has the time a source last
    stated a property's value over another write's, or "" for a value the target refused, which only wins over
    another refused one. moved marks values from another target. starts has every start stated of a relation, with its
    time (see stated_starts), dropped the times the source stopped stating it with its text
    unchanged, and returned those it stated it again after its current text dropped it.

    @param held (Mapping[str, Any]): the values held.
    @param more (Mapping[str, Any]): the values added.
    @param at (str | None): when the source stated the values added, if the target took them then.
    @return (dict[str, Any]): properties, aliases, earlier, ended, again, moved, and said, each left out when empty.
    """
    if not held and more.keys() <= {"properties", "aliases"}:
        only = {"properties": dict(more.get("properties", {})), "aliases": _dedup_list(more.get("aliases", []))}
        return {k: v for k, v in only.items() if v}
    kept, last, again = held.get("properties", {}), held.get("again", {}), more.get("again", {})
    won = {
        k: v for k, v in more.get("properties", {}).items() if k not in kept or again.get(k) != "" or last.get(k) == ""
    }
    properties = {**kept, **won}
    aliases = _dedup_list([*held.get("aliases", []), *more.get("aliases", [])])
    was, added = _values_by_key(held), _values_by_key(more)
    earlier, ended = {}, {}
    for key, value in properties.items():
        lost = {**was.get(key, {}), **added.get(key, {})}
        del lost[_json_key(value)]
        if lost:
            earlier[key] = list(lost.values())
            ends = {**_ended(more, key), **_ended(held, key)}
            now = _json_key(kept[key]) if key in kept else None
            if at and key in kept and not ends.get(now):
                ends[now] = [last.get(key), at]
            begun = _OPEN if None in ends.values() and not last.get(key) else last.get(key)
            ended[key] = [ends.get(index, [begun, at] if at else None) for index in lost]
    out = {**held, **more, "properties": properties, "aliases": aliases, "earlier": earlier, "ended": ended}
    out["again"] = {k: v for k, v in last.items() if v or k not in won} | {k: v for k, v in again.items() if k in won}
    out["moved"] = held.get("moved") or more.get("moved")
    said = dict(held.get("said", {}))
    for key, new in more.get("said", {}).items():
        old = said.get(key, [])
        if not old or old[-1][1] < more.get("since", "") or not _json_equal(old[-1][0], new[-1][0]):
            said[key] = [*old, *new]
    starts = [*held.get("starts", []), *more.get("starts", [])]
    starts = sorted((s for i, s in enumerate(starts) if s not in starts[:i]), key=lambda s: s[1])
    times = {k: sorted({*held.get(k, []), *more.get(k, [])}) for k in ("dropped", "returned")}
    out.update(said=said, starts=starts, **times, since="")
    return {k: v for k, v in out.items() if v}


def _json_key(value: Any) -> Hashable:
    """Index a stored JSON value, so two values share a key exactly when _json_equal finds them equal.

    @param value (Any): the JSON value.
    @return (Hashable): the key.
    """
    if isinstance(value, dict):
        return dict, frozenset((k, _json_key(v)) for k, v in value.items())
    if isinstance(value, list):
        return list, *map(_json_key, value)
    return (bool, value) if isinstance(value, bool) else value


def _ended(values: Mapping[str, Any], key: str) -> dict[Hashable, list[Any] | None]:
    """When a source stated and changed each earlier value of a property.

    @param values (Mapping[str, Any]): the values, as _add_values returns them.
    @param key (str): the property key.
    @return (dict[Hashable, list[Any] | None]): both times, or None where not known, each under its value's _json_key.
    """
    earlier = values.get("earlier", {}).get(key, [])
    return dict(zip(map(_json_key, earlier), values.get("ended", {}).get(key) or [None] * len(earlier), strict=True))


def _values_by_key(values: Mapping[str, Any]) -> dict[str, dict[Hashable, Any]]:
    """Every value some statements gave each property, the newest last.

    @param values (Mapping[str, Any]): the values, as _add_values returns them.
    @return (dict[str, dict[Hashable, Any]]): the values by property key, each under its _json_key.
    """
    earlier = values.get("earlier", {})
    return {
        key: {_json_key(v): v for v in (*earlier.get(key, []), value)}
        for key, value in values.get("properties", {}).items()
    }


_FACT_FIELDS = {"preference": ("strength", "about_entity"), "decision": ("summary", "rationale", "outcome_entity")}
_REF_FIELDS = ("about_entity", "outcome_entity")


def _fact_values(kind: str, fact: Mapping[str, Any]) -> dict[str, Any]:
    """The own fields and property values a preference or decision gives, a property under the key properties.<name>.

    @param kind (str): preference or decision.
    @param fact (Mapping[str, Any]): the fact's fields. A None one is not stated, and a None property clears its key.
    @return (dict[str, Any]): the values by key.
    """
    own = {k: fact[k] for k in _FACT_FIELDS[kind] if fact.get(k) is not None}
    given = {f"properties.{k}": v for k, v in _canon_props(fact.get("properties")).items()}
    return {k: _whole_floats_as_ints(v) for k, v in {**own, **given}.items()}


def _same_value(key: str, left: Any, right: Any) -> bool:
    """Compare two values of a preference's field or property, a strength as _same_strength does.

    @param key (str): the key, as _fact_values gives it.
    @param left (Any): the first value.
    @param right (Any): the second value.
    @return (bool): whether they are the same value.
    """
    return _same_strength(left, right) if key == "strength" else _json_equal(left, right)


def _said(
    values: Mapping[str, Any],
    at: datetime,
    since: datetime | None = None,
    through: Mapping[str, list[str]] | None = None,
) -> dict[str, Any]:
    """Put a preference's values in the form its evidence record keeps, each a [value, time, merge ids] statement,
    the ids being those of the merges that rewrote an entity id.

    @param values (Mapping[str, Any]): the values, as _fact_values gives them.
    @param at (datetime): when they were stated.
    @param since (datetime | None): when the stored fact was last written, this write included.
    @param through (Mapping[str, list[str]] | None): the merge ids behind each entity id a merge rewrote, by key.
    @return (dict[str, Any]): the values for _add_values.
    """
    said = {k: [[v, to_iso(at), (through or {}).get(k, [])]] for k, v in values.items()}
    return {"said": said, "since": to_iso(since) or ""}


def stated_facts(
    preferences: Iterable[PreferenceInput], decisions: Iterable[DecisionTraceInput]
) -> dict[str, dict[str, Any]]:
    """The values an insert states for each preference and decision, for record_evidence to keep.

    @param preferences (Iterable[PreferenceInput]): the preferences to write.
    @param decisions (Iterable[DecisionTraceInput]): the decisions to write, before stored fields fill them in.
    @return (dict[str, dict[str, Any]]): the values by preference or decision id.
    """
    given: dict[str, dict[str, Any]] = {}
    for p in preferences:
        pid = p.id or _ids.preference_id(p.subject_entity, p.stance, p.key, p.value_entity)
        given.setdefault(pid, {}).update(_fact_values("preference", p.model_dump()))
    for d in decisions:
        tid = d.id or _ids.decision_id(d.actor_entity, d.title)
        given.setdefault(tid, {}).update(_fact_values("decision", d.model_dump()))
    return given


def taken_values(given: DecisionTraceInput, dec: DecisionTraceInput) -> dict[str, Any]:
    """The values an insert states for a decision that its write takes, without those a stored one keeps its own over.

    @param given (DecisionTraceInput): the decision as inserted.
    @param dec (DecisionTraceInput): the decision to write.
    @return (dict[str, Any]): the values taken.
    """
    written = _fact_values("decision", dec.model_dump())
    stated = _fact_values("decision", given.model_dump())
    return {k: v for k, v in stated.items() if _json_equal(written.get(k), v)}


async def hand_facts(
    runner: GraphPrimitives, ns: str, ids: Iterable[str], evidence: Collection[Evidence]
) -> list[tuple[str, dict]]:
    """Build the record of the hand write of each stored preference and decision with no evidence, before a source
    writes over the values it gave.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param ids (Iterable[str]): the preference and decision ids the write is about to state.
    @param evidence (Collection[Evidence]): the write's source-level evidence, empty for a write without a source.
    @return (list[tuple[str, dict]]): the evidence ids and properties to write, none for a write without a source.
    """
    ids = sorted(ids)
    if not ids or not evidence:
        return []
    backed = await _evidence_of(runner, ns, ids)
    starts = await _first_written(runner, ns, [t for t in ids if t not in backed])
    traces = await _nodes_by_id(runner, ns, L_TRACE, list(starts))
    records = []
    for tid, start in starts.items():
        said: dict[str, Any] = {}
        if tid in traces:
            said = _add_values({}, _said(_fact_values("decision", traces[tid]), start))
        for edge in sorted(await _typed_edge_versions(runner, ns, tid, _is_preference_type), key=_revision):
            stored = {**edge["props"], "properties": _stored_json(edge["props"], "properties_json", {}, dict)}
            values = {**dict.fromkeys(said.get("said", {})), **_fact_values("preference", stored)}
            said = _add_values(said, _said(values, _parse_iso(stored["created_at"])))
        row = encode_evidence_props(ns=ns, id=_hand_id(tid), target_id=tid, evidence=HAND)
        records.append((row["id"], {**row, **_values_props(said), "created_at": to_iso(start)}))
    return records


async def write_hand_facts(
    runner: GraphPrimitives, ns: str, records: list[tuple[str, dict]], stated: Collection[str]
) -> None:
    """Store the records of hand writes hand_facts built, for the preferences and decisions a source then wrote.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param records (list[tuple[str, dict]]): the evidence ids and properties to write.
    @param stated (Collection[str]): the ids the source wrote.
    @return (None): nothing.
    """
    for batch in _batches([(evid, row) for evid, row in records if row["target_id"] in stated]):
        await runner.upsert_nodes(ns, L_EVIDENCE, batch)


async def edit_hand_fact(
    runner: GraphPrimitives, ns: str, target: str, values: Mapping[str, Any], at: datetime, since: datetime
) -> None:
    """Add a hand update to the values the record of a preference's or decision's hand write keeps, or to an EDITED
    record when only sources state it. One with no evidence needs neither, as what it stores shows what was written.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param target (str): the preference or decision id.
    @param values (Mapping[str, Any]): the values set, as _fact_values gives them, None for one cleared.
    @param at (datetime): the update's timestamp.
    @param since (datetime): when the target was last written, which an update that changes nothing is not.
    @return (None): nothing.
    """
    hand, edited = _hand_id(target), _hand_id(target, EDITED)
    rows = await _nodes_by_id(runner, ns, L_EVIDENCE, [hand, edited])
    row = rows.get(hand) or rows.get(edited)
    if row is None:
        if not await runner.match_nodes(ns, L_EVIDENCE, equals={"target_id": target}, limit=1):
            return
        row = encode_evidence_props(ns=ns, id=edited, target_id=target, evidence=EDITED)
        row["created_at"] = to_iso(at)
    values = _add_values(evidence_values(row), _said(values, at, since))
    await runner.upsert_node(ns, L_EVIDENCE, row["id"], {**row, **_values_props(values)})


async def rename_stated_refs(
    runner: GraphPrimitives,
    ns: str,
    targets: Iterable[str],
    renamed: Mapping[str, str],
    merge: str | None = None,
    back: bool = False,
) -> None:
    """Point the entity ids the evidence of some preferences and decisions keeps at the ids those entities now have.
    A new entity type also reaches the evidence of others, as no merge record leads erase to the new id.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param targets (Iterable[str]): the preference ids.
    @param renamed (Mapping[str, str]): each entity id to its new id.
    @param merge (str | None): the merge that moves them, or None for a new entity type.
    @param back (bool): undo the merge, which gives back only the ids it moved.
    @return (None): nothing.
    """
    rows = await _nodes_where(runner, ns, L_EVIDENCE, "target_id", sorted(set(targets)))
    if merge is None:
        rows = [r for r in rows if r.get("ref") not in renamed]
        rows += await _nodes_where(runner, ns, L_EVIDENCE, "ref", sorted(renamed))
    changed = []
    for row in rows:
        values = evidence_values(row)
        said = values.get("said", {})
        new = {}
        for key in _REF_FIELDS:
            new[key] = [
                [renamed[ref], at, via[:-1] if back else [*via, merge] if merge else via]
                if ref in renamed and (not back or via[-1:] == [merge])
                else [ref, at, via]
                for ref, at, via in said.get(key, [])
            ]
        if any(new[k] != said.get(k, []) for k in new):
            kept = {k: v for k, v in {**said, **new}.items() if v}
            changed.append((row["id"], {**row, **_values_props({**values, "said": kept})}))
    for batch in _batches(changed):
        await runner.upsert_nodes(ns, L_EVIDENCE, batch)


def edits_before(rows: Iterable[dict[str, Any]], at: str) -> list[dict[str, Any]]:
    """Take the values stated from some time on off the EDITED records among some evidence rows.

    @param rows (Iterable[dict[str, Any]]): evidence rows.
    @param at (str): the time.
    @return (list[dict[str, Any]]): the rows, without an EDITED record that has no value left.
    """
    out = []
    for row in rows:
        if row["source_version"] == EDITED.source_version:
            said = {k: [s for s in v if s[1] < at] for k, v in evidence_values(row).get("said", {}).items()}
            if not any(said.values()):
                continue
            bare = {k: v for k, v in row.items() if k != "ref"}
            row = {**bare, **_values_props({"said": {k: v for k, v in said.items() if v}})}
        out.append(row)
    return out


async def join_said(runner: GraphPrimitives, ns: str, rows: list[tuple[str, dict]]) -> list[tuple[str, dict]]:
    """Add to evidence rows about to be stored the preference values the rows they replace hold, oldest first.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rows (list[tuple[str, dict]]): the evidence ids and properties to write.
    @return (list[tuple[str, dict]]): the same rows with both sets of values.
    """
    facts = [evid for evid, row in rows if lower(row["target_id"].partition(":")[0]) in _FACT_FIELDS]
    stored = await _nodes_by_id(runner, ns, L_EVIDENCE, facts)
    out = []
    for evid, row in rows:
        had = evidence_values(stored.get(evid, {})).get("said", {})
        if had:
            said = evidence_values(row).get("said", {})
            both = {k: [*had.get(k, []), *said.get(k, [])] for k in {**had, **said}}
            both = {
                k: sorted((s for i, s in enumerate(v) if s not in v[:i]), key=lambda s: s[1]) for k, v in both.items()
            }
            row = {**row, **_values_props({**evidence_values(row), "said": both})}
        out.append((evid, row))
    return out


def evidence_values(props: Mapping[str, Any]) -> dict[str, Any]:
    """The property values and aliases a stored evidence row's statements gave its target.

    @param props (Mapping[str, Any]): the stored evidence row.
    @return (dict[str, Any]): properties, aliases, and earlier property values, empty for a row that recorded none.
    """
    return _stored_json(props, "values_json", {}, dict)


def stated_starts(row: Mapping[str, Any]) -> list[list[Any]]:
    """The starts a source stated of a relation directly, as [start, time stated] pairs, oldest first.

    A record keeps them from its first dated or repeated statement on. One that kept none has a single statement with
    no start, made when it was recorded, unless a merge moved it there.

    @param row (Mapping[str, Any]): the stored evidence row.
    @return (list[list[Any]]): the pairs, with None as the start of a statement that gave none.
    """
    first = [[None, row["created_at"]]] if row.get("created_at") and evidence_via(dict(row))[0] == DIRECT else []
    return evidence_values(row).get("starts") or first


def _values_props(values: Mapping[str, Any]) -> dict[str, Any]:
    """The evidence row property that keeps an insert's stated values, and the entity id they last named.

    @param values (Mapping[str, Any]): the values, as _add_values gives them.
    @return (dict[str, Any]): the row properties, empty when nothing was stated.
    """
    named = [s for key in _REF_FIELDS for s in values.get("said", {}).get(key, []) if s[0] is not None]
    return {**({"values_json": _dumps(values)} if values else {}), **({"ref": named[-1][0]} if named else {})}


def via_of(merge_ids: Iterable[str]) -> str:
    """The via entry of a statement that the given merges rewrote, or DIRECT for none.

    @param merge_ids (Iterable[str]): the merge ids.
    @return (str): the entry.
    """
    return " ".join(sorted(set(merge_ids)))


def moved_via(row: dict[str, Any], statements: Iterable[str]) -> list[str]:
    """The via entries of an evidence row a later merge moves: each it held, with that merge's statements added.

    @param row (dict[str, Any]): the stored evidence row.
    @param statements (Iterable[str]): the moving merge's statements, as via_of gives them.
    @return (list[str]): the entries to record on the moved row.
    """
    return _dedup_list(via_of([*held.split(), *s.split()]) for held in evidence_via(row) for s in statements)


_WITNESS_FROM = 16
_WITNESS_EVIDENCE = 256
_ERASE_SAMPLE = 32


def _witness_id(target: str) -> str:
    """The id of a target's source count witness (see _witnessed).

    @param target (str): the entity or relation id.
    @return (str): the witness id.
    """
    return f"{L_SOURCE_COUNT}:{target}"


async def _drop_witnesses(runner: GraphPrimitives, ns: str, targets: list[str]) -> None:
    """Delete the source count witnesses of targets whose live sources change outside an insert, so the next insert
    recounts them; a retired relation keeps its count and would otherwise pass the witness check.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param targets (list[str]): the entity and relation ids.
    @return (None): nothing.
    """
    for batch in _batches([_witness_id(t) for t in targets]):
        await runner.delete_nodes(ns, L_SOURCE_COUNT, batch)


async def _witnessed(runner: GraphPrimitives, ns: str, held: Mapping[str, int]) -> dict[str, list[str]]:
    """List the targets whose stored source count the write that last raised it finished, so it can be added to.

    A write that raises a target's count first stores a witness with the new count and the evidence it adds; one that
    adds more than _WITNESS_EVIDENCE records stores none, so the old witness no longer matches the count. The
    count can be added to when it still equals the witness's and that evidence is all stored; a write stopped before
    its evidence, or a count changed since by another path, sends the target back to a full recount.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param held (Mapping[str, int]): each target's stored source count.
    @return (dict[str, list[str]]): the evidence ids in the witness of each target whose stored count is whole.
    """
    stored = await _nodes_by_id(runner, ns, L_SOURCE_COUNT, [_witness_id(t) for t in held])
    marks = {t: m for t in held if (m := stored.get(_witness_id(t))) and m.get("count") == held[t]}
    found = await _nodes_by_id(runner, ns, L_EVIDENCE, _dedup_list(e for m in marks.values() for e in m["evidence"]))
    return {t: m["evidence"] for t, m in marks.items() if all(e in found for e in m["evidence"])}


class SourceCounts(NamedTuple):
    counts: dict[str, int]
    evidence: dict[str, list[str]]


async def lock_hubs(
    runner: GraphPrimitives, ns: str, ids: Iterable[str], lock: bool = True
) -> tuple[SourceCounts, set[str]]:
    """Lock the entities among some ids that _WITNESS_FROM or more sources state, so no other writer changes their
    counts until this write commits, and read which of the counts are whole (see _witnessed).

    Fifteen or more other sources still state an entity with a whole count, so no edit of one source retires it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param ids (Iterable[str]): the candidate ids, of any kind.
    @param lock (bool): take the locks; False only reads, for a dry run.
    @return (tuple[SourceCounts, set[str]]): the whole counts with the evidence their witnesses name, and the ids of
        every such entity, whole or not.
    """
    nodes = await _nodes_by_id(runner, ns, L_ENTITY, sorted(set(ids)))
    hubs = [eid for eid in sorted(nodes) if (nodes[eid].get("source_count") or 0) >= _WITNESS_FROM]
    if hubs and lock:
        await _lock_nodes(runner, ns, L_ENTITY, hubs)
        if getattr(runner, "lock_refreshes_reads", True) is not False:
            nodes = await _nodes_by_id(runner, ns, L_ENTITY, hubs)
    counts = {eid: nodes[eid].get("source_count") or 0 for eid in hubs if eid in nodes}
    whole = await _witnessed(runner, ns, {eid: n for eid, n in counts.items() if n >= _WITNESS_FROM})
    return SourceCounts({eid: counts[eid] for eid in whole}, whole), set(hubs)


async def keep_witnesses(
    runner: GraphPrimitives, ns: str, counted: SourceCounts, marks: Collection[tuple[str, dict]] = ()
) -> None:
    """Store the witnesses of the counts a write changed or kept, as its last step, so the next write that names the
    target does not read all its evidence.

    The version marks and the counts are read back first. A store that queues writes then has them stored, and a count
    another path changed since gets no witness.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param counted (SourceCounts): the counts, and the evidence to name for each target to store a witness for.
    @param marks (Collection[tuple[str, dict]]): the version marks the counts rely on, already written.
    @return (None): nothing.
    """
    due = [t for t, n in counted.counts.items() if n >= _WITNESS_FROM and t in counted.evidence]
    if not due:
        return
    versions = await _nodes_by_id(runner, ns, L_SOURCE_VERSION, [sid for sid, _ in marks])
    if any(sid not in versions or versions[sid].get("replaced_by") != row.get("replaced_by") for sid, row in marks):
        return
    stored = await _nodes_by_id(runner, ns, L_ENTITY, due)
    rows = [
        (wid, {"id": wid, "ns": ns, "target_id": t, "count": counted.counts[t], "evidence": counted.evidence[t]})
        for t, wid in zip(due, map(_witness_id, due), strict=True)
        if stored.get(t, {}).get("source_count") == counted.counts[t]
    ]
    for batch in _batches(rows):
        await runner.upsert_nodes(ns, L_SOURCE_COUNT, batch)


async def _held_sources(
    runner: GraphPrimitives, ns: str, targets: list[str], sources: list[str], held: Mapping[str, int]
) -> tuple[dict[str, set[str]], dict[str, int], set[str]]:
    """Read what the targets' counts start from: the live sources of a target with a whole stored count among the
    given sources only, and every live source of any other target.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param targets (list[str]): the targets that gain an evidence record.
    @param sources (list[str]): the sources of the records they gain.
    @param held (Mapping[str, int]): the stored source count of each target the caller read.
    @return (tuple[dict[str, set[str]], dict[str, int], set[str]]): each target's live sources read, the count of its
        live sources left unread, and the targets with no evidence at all.
    """
    whole = await _witnessed(runner, ns, {t: held[t] for t in targets if held.get(t, 0) >= _WITNESS_FROM})
    rest = [t for t in targets if t not in whole]
    held_rows = await _nodes_where(runner, ns, L_EVIDENCE, "target_id", rest)
    sources_of = await _live_sources(runner, ns, held_rows)
    rows: list[dict] = []
    for batch in _batches(list(whole)):
        for of in _batches(sources):
            fetch = partial(runner.match_nodes, ns, L_EVIDENCE, any_of={"target_id": batch, "source_id": of})
            rows += await _paged(fetch, page=_BATCH)
    live = await _live_sources(runner, ns, rows)
    unread: dict[str, int] = {}
    for t in whole:
        sources_of[t] = live.get(t, set())
        unread[t] = held[t] - len(sources_of[t])
    return sources_of, unread, set(rest).difference(row["target_id"] for row in held_rows)


def _add_hand_writes(
    pending: dict[str, tuple[str, Evidence, dict[str, None]]],
    gave: dict[str, dict[str, Any]],
    bare: set[str],
    unbacked: set[str],
    stored_props: Mapping[str, Mapping[str, Any]],
) -> dict[str, dict[str, Any]]:
    """Add the record of the hand write behind each stored target that gets its first evidence, and drop the ones
    that a target with no evidence implies. One with no evidence but a source count is what a source's write stopped
    before its evidence left, not a hand write.

    @param pending (dict[str, tuple[str, Evidence, dict[str, None]]]): the evidence to record by id, updated in place.
    @param gave (dict[str, dict[str, Any]]): each record's stated values by id, updated in place.
    @param bare (set[str]): the stored targets with no evidence.
    @param unbacked (set[str]): the targets with no evidence, stored or new.
    @param stored_props (Mapping[str, Mapping[str, Any]]): the stored properties by target id.
    @return (dict[str, dict[str, Any]]): by record id, when each hand write added was made, so a later source's value
        is newer, and when relations.end ended it.
    """
    made: dict[str, dict[str, Any]] = {}
    backed = {t for t, ev, statements in pending.values() if ev.source_id or ev != HAND or list(statements) != [DIRECT]}
    for target in sorted(unbacked & {t for t, *_ in pending.values()}):
        if target not in backed:
            del pending[_hand_id(target)]
        elif target in bare and (props := stored_props.get(target)) and not props.get("source_count"):
            record = _hand_record(props)
            evid = _hand_id(target, record)
            pending.setdefault(evid, (target, record, {}))[2].setdefault(DIRECT)
            gave[evid] = _add_values(_hand_values(props), gave.get(evid, {}))
            made[evid] = {"created_at": props["created_at"]}
            if record == ENDED:
                made[evid]["ended_at"] = props["invalidated_at"]
    return made


async def _with_hand_ends(
    runner: GraphPrimitives, ns: str, bare: set[str], stored_props: Mapping[str, Mapping[str, Any]]
) -> dict[str, Mapping[str, Any]]:
    """Show the end relations.end gave each relation with no evidence that another relation retires before that end.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param bare (set[str]): the stored targets with no evidence.
    @param stored_props (Mapping[str, Mapping[str, Any]]): the newest stored properties by target id.
    @return (dict[str, Mapping[str, Any]]): the properties, with that end in place of the other relation's.
    """
    out = dict(stored_props)
    bounded = sorted(t for t in bare if out.get(t, {}).get("invalidated_by"))
    for rid, edges in (await _relation_versions(runner, ns, bounded)).items():
        end = _scheduled_explicit_end(map(_relation_of, edges))
        if end is not None:
            out[rid] = {**out[rid], "invalidated_by": None, "invalidated_at": to_iso(end.invalidated_at)}
    return out


async def _plan_evidence(
    runner: GraphPrimitives,
    ns: str,
    items: list[tuple[str, Evidence]],
    *,
    new_targets: set[str],
    via: list[list[str]] | None = None,
    held: Mapping[str, int] | None = None,
    count: bool = True,
    values: Sequence[Mapping[str, Any]] | None = None,
    stored_props: Mapping[str, Any] | Callable[[], Awaitable[Mapping[str, Any]]] | None = None,
    moving: bool = False,
    at: datetime | None = None,
    current: Mapping[str, Entity | Relation] | None = None,
    first: bool = False,
    starts: Mapping[str, datetime | None] | None = None,
    returned: Collection[str] = (),
) -> tuple[list[tuple[str, dict]], dict[str, int]]:
    """Find which evidence records are not stored yet and how many distinct sources each target then holds.

    Records are looked up by id first; only a target missing a record is then read for the sources it already has.
    Evidence from a replaced source version does not count, so a removed source stops counting.
    The count is the distinct sources the target's evidence will hold, not an increment on a count read before a
    write that may have stopped, so a write retried after one that stopped between the count and the evidence ends
    on the same number. A target with a whole stored count in held (see _witnessed) reads only its evidence from the
    records' sources and adds the new ones to that count; any other target reads all its evidence. A target with no
    stored version has no stored evidence, so targets in new_targets skip both lookups.
    Each record also lists the statements that wrote it (see evidence_via), so an unmerge moves exactly the rows a
    merge carried; a stored record that gains a statement is rewritten with its original created_at. Each record
    also keeps the property values and aliases its statements gave (see stated_values), so erase_source can take
    back what only one source wrote.

    HAND as the evidence is a write without a source. A target with no evidence was written by hand, so nothing is
    stored for one no source states. When a source first states a stored target with no evidence, the hand write is
    recorded with it (see is_hand), as is one on a target a source stated.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param items (list[tuple[str, Evidence]]): (target id, evidence) pairs to record, HAND for one with no source.
    @param new_targets (set[str]): targets known to have no stored evidence.
    @param via (list[list[str]] | None): each item's statements, as via_of gives them; None for all direct.
    @param held (Mapping[str, int] | None): the stored source count of targets the caller read under its lock.
    @param count (bool): count sources; False skips the reads for a caller that stores no count.
    @param values (Sequence[Mapping[str, Any]] | None): each item's stated values, as stated_values gives them; None
        for none.
    @param stored_props (Mapping[str, Any] | Callable | None): the properties of the stored entities and
        relation versions among the targets, placeholders left out, to record a hand write from, or a function that
        reads them, called only when a target has no evidence.
    @param moving (bool): the records already back another target, as in a merge, so one from a replaced source version
        does not count.
    @param at (datetime | None): the write's timestamp, for a stored record that states a value anew.
    @param current (Mapping[str, Entity | Relation] | None): the stored targets before the write.
    @param first (bool): the records' source has no stored evidence, so none of them is looked up.
    @param starts (Mapping[str, datetime | None] | None): the start stated of each relation, which its records keep
        with the time (see stated_starts); a repeated one only when the relation was written since.
    @param returned (Collection[str]): the ids the source states again after its current text dropped them.
    @return (tuple[list[tuple[str, dict]], dict[str, int]]): the records to write, and the source count of each target
        that gains a source or the record of a hand write, since a retired relation it states again keeps an old one.
    """
    pending: dict[str, tuple[str, Evidence, dict[str, None]]] = {}
    gave: dict[str, dict[str, Any]] = {}
    for i, (target, ev) in enumerate(items):
        evid = _ids.evidence_id(
            target, ev.source_id, ev.source_version, ev.chunk_id, ev.quote, ev.start_offset, ev.end_offset
        )
        pending.setdefault(evid, (target, ev, {}))[2].update(dict.fromkeys([DIRECT] if via is None else via[i]))
        if values is not None:
            one = {**values[i], "moved": True} if moving and values[i].get("properties") else dict(values[i])
            gave[evid] = _add_values(gave[evid], one) if evid in gave else one
    known = [evid for evid, (target, *_) in pending.items() if target not in new_targets]
    stored = {} if first else await _nodes_by_id(runner, ns, L_EVIDENCE, known)
    unstored = [evid for evid in known if evid not in stored or is_hand(stored[evid])]
    sources_of: dict[str, set[str]] = {}
    unread: dict[str, int] = {}
    bare: set[str] = set()
    if count and unstored:
        sources_of, unread, bare = await _held_sources(
            runner,
            ns,
            _dedup_list(pending[evid][0] for evid in unstored),
            _dedup_list(pending[evid][1].source_id for evid in unstored),
            held or {},
        )
    if callable(stored_props):
        stored_props = await stored_props() if bare else {}
    stored_props = await _with_hand_ends(runner, ns, bare, stored_props or {})
    made = _add_hand_writes(pending, gave, bare, bare | new_targets, stored_props)
    replaced: set[str | None] = set()
    if count and moving:
        rows = [{"source_version": ev.source_version} for evid, (_, ev, _) in pending.items() if evid not in stored]
        versions = await _evidence_versions(runner, ns, rows)
        replaced = {sv for sv, props in versions.items() if props.get("replaced_by")}
    stating = starts or {}
    records: list[tuple[str, dict]] = []
    counts: dict[str, int] = {}
    added: dict[str, list[str]] = {}
    for evid, (target, ev, statements) in pending.items():
        hand = not ev.source_id and ev in (HAND, ENDED, KEPT, EDITED)
        if hand and target not in new_targets:
            counts.setdefault(target, unread.get(target, 0) + len(sources_of.get(target, ())))
        if evid in stored:
            held_via = evidence_via(stored[evid])
            new_via = [s for s in statements if s not in held_via]
            had = evidence_values(stored[evid])
            given, holds = gave.get(evid, {}), None if moving else (current or {}).get(target)
            taken = to_iso(at) if holds else None
            if holds and taken:
                since = to_iso(holds.updated_at if isinstance(holds, Entity) else holds.created_at) or ""
                last, start, old = had.get("again", {}), stored[evid].get("created_at") or "", holds.properties
                more = given.get("properties", {}).items()
                again = given.get("again", {})
                changed = [k for k, v in more if last.get(k, start) < since or not _json_equal(old.get(k), v)]
                given = {**given, "again": {**dict.fromkeys(changed, taken), **again}}
            if said := given.get("starts"):
                given = {**given, "starts": [*stated_starts(stored[evid]), *said]}
            elif target in stating and DIRECT in statements and not hand:
                said, back = stated_starts(stored[evid]), target in returned
                since = max((to_iso(holds.created_at) if holds else None) or "", had.get("dropped", [""])[-1])
                last = said[-1] if said else None
                if back or DIRECT in new_via or not last or last[0] != to_iso(stating[target]) or last[1] < since:
                    given = {**given, "starts": [*said, [to_iso(stating[target]), to_iso(at)]]}
                    given |= {"returned": [to_iso(at)]} if back else {}
            more = _add_values(given, had) if moving else _add_values(had, given, taken)
            if new_via or not _json_equal(more, had):
                grown: dict[str, Any] = {"via": [*held_via, *new_via]} if new_via else {}
                if DIRECT in new_via and is_hand(stored[evid]):
                    grown["direct_at"] = None
                records.append((evid, {**stored[evid], **grown, **_values_props(more)}))
            continue
        props = encode_evidence_props(ns=ns, id=evid, target_id=target, evidence=ev)
        if list(statements) != [DIRECT]:
            props["via"] = list(statements)
        if target in stating and DIRECT in statements and not hand:
            first_start = [[to_iso(stating[target]), to_iso(at)]] if stating[target] else []
            back_at = [to_iso(at)] if target in returned else []
            gave[evid] = {**gave.get(evid, {}), "starts": first_start, "returned": back_at}
        props.update(_values_props(_add_values({}, gave.get(evid, {}))))
        props.update(made.get(evid, {}))
        records.append((evid, props))
        if hand:
            continue
        added.setdefault(target, []).append(evid)
        sources = sources_of.setdefault(target, set())
        if count and ev.source_id not in sources and ev.source_version not in replaced:
            sources.add(ev.source_id)
            counts[target] = unread.get(target, 0) + len(sources)
    marks = [
        (_witness_id(t), {"id": _witness_id(t), "ns": ns, "target_id": t, "count": n, "evidence": added[t]})
        for t, n in counts.items()
        if n >= _WITNESS_FROM and t in added and len(added[t]) <= _WITNESS_EVIDENCE and t not in new_targets
    ]
    for batch in _batches(marks):
        await runner.upsert_nodes(ns, L_SOURCE_COUNT, batch)
    return records, counts


async def record_evidence(
    runner: GraphPrimitives,
    ns: str,
    targets: Iterable[str],
    evidence: list[Evidence],
    known: datetime,
    values: Mapping[str, Mapping[str, Any]] | None = None,
) -> None:
    """Record an insert's source-level evidence for the preferences and decisions it stated, so replace_source can
    retire one that only replaced versions stated. A write without a source is recorded, as HAND, for the ones that
    have evidence: one with none was written by hand.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param targets (Iterable[str]): the preference and decision ids.
    @param evidence (list[Evidence]): the insert's source-level evidence, empty for a write without a source.
    @param known (datetime): the write's timestamp.
    @param values (Mapping[str, Mapping[str, Any]] | None): the values stated of a target, by its id.
    @return (None): nothing.
    """
    if not evidence:
        targets, evidence = await _evidence_of(runner, ns, targets), [HAND]
    items = [(t, ev) for t in targets for ev in evidence]
    gave = [(values or {}).get(t, {}) for t, _ in items]
    records, _ = await _plan_evidence(runner, ns, items, new_targets=set(), count=False, values=gave)
    await _write_evidence(runner, ns, records, known)


async def _write_hand(
    runner: GraphPrimitives, ns: str, records: list[tuple[str, dict]], known: datetime, every: bool = False
) -> list[tuple[str, dict]]:
    """Write the records of hand writes, before the source counts that would hide them from a retry.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param records (list[tuple[str, dict]]): the evidence ids and properties to write.
    @param known (datetime): the write's timestamp.
    @param every (bool): write the other records too, right after.
    @return (list[tuple[str, dict]]): the other records, to write last.
    """
    await _write_evidence(runner, ns, [r for r in records if is_hand(r[1])], known)
    if every:
        await _write_evidence(runner, ns, [r for r in records if not is_hand(r[1])], known)
        return []
    return [r for r in records if not is_hand(r[1])]


async def _write_evidence(runner: GraphPrimitives, ns: str, records: list[tuple[str, dict]], known: datetime) -> None:
    """Write evidence records, each new one stamped with the write that recorded it, for known_at reads.

    A stored record rewritten with more statements keeps the created_at it already has, which orders the values its
    writers gave. A direct_at of None, which _plan_evidence sets on the record of a hand write that a merge moved to
    the fact and that is now stated of it directly too, becomes the time of this write.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param records (list[tuple[str, dict]]): the evidence ids and properties to write.
    @param known (datetime): the write's timestamp.
    @return (None): nothing.
    """
    if records:
        stamp = to_iso(known)
        rows = [(evid, {"created_at": stamp, **props}) for evid, props in records]
        for _, props in rows:
            if "direct_at" in props:
                props["direct_at"] = props["direct_at"] or stamp
        await runner.upsert_nodes(ns, L_EVIDENCE, rows)


async def list_evidence(
    runner: GraphPrimitives, ns: str, target_id: str, *, kind: str, skip: int, limit: int
) -> list[EvidenceRecord]:
    """List the evidence records supporting one entity or relation, ordered by evidence id.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param target_id (str): the entity or relation id.
    @param kind (str): "entity" or "relation", for validation and the not-found error.
    @param skip (int): rows to skip.
    @param limit (int): maximum rows.
    @return (list[EvidenceRecord]): the evidence, marked by whether its source still states it; raises NotFoundError
        when the target is unknown, whatever the cursor.
    """
    if kind == "entity":
        target_id = _ids.canonical_entity_id(target_id)
    else:
        _ids._require_str(f"{kind} id", target_id, "id")
    records = (HAND, ENDED, KEPT, EDITED)
    hidden = await _nodes_by_id(runner, ns, L_EVIDENCE, [_hand_id(target_id, record) for record in records])
    rows = await runner.match_nodes(
        ns, L_EVIDENCE, equals={"target_id": target_id}, skip=skip, limit=limit + len(hidden)
    )
    before = sum(evid < row["id"] for row in rows[:1] for evid in hidden)
    rows = [row for row in rows if not is_hand(row)][before : before + limit]
    if not rows:
        if kind == "entity":
            if not await runner.node_exists(ns, L_ENTITY, target_id):
                raise await missing_entity(runner, ns, target_id)
        elif not await relation_exists(runner, ns, target_id):
            raise NotFoundError("Relation", target_id, namespace=ns)
    versions = await _evidence_versions(runner, ns, rows)
    return [
        EvidenceRecord(
            **dict(decode_evidence(r)), is_current=not versions.get(r["source_version"], {}).get("replaced_by")
        )
        for r in rows
    ]


async def _delete_evidence(runner: GraphPrimitives, ns: str, target_id: str) -> None:
    await runner.delete_nodes_by(ns, L_EVIDENCE, equals={"target_id": target_id})


def placeholder_identity(eid: str) -> tuple[str, str]:
    """The type and name a placeholder for an entity id carries, read from the id the way entity_id writes it.

    @param eid (str): the canonical entity id the placeholder stands in for.
    @return (tuple[str, str]): the id's type prefix and its name part with hyphens read as spaces, or the name part
        as is when that leaves nothing; raises ValidationError when no entity can have the id.
    """
    prefix, _, rest = eid.partition(":")
    name = " ".join(part for part in rest.split("-") if part) or rest
    try:
        _ids._require_entity_shape(eid)
        _validate_entity_identity(eid, prefix, name)
        _require_id_matches_type(eid, prefix)
    except ValidationError as exc:
        raise ValidationError(f"cannot create a placeholder for entity {eid!r}: {exc}") from None
    return prefix, name


async def _entity_known(
    runner: GraphPrimitives, ns: str, eid: str, known: set[str] | frozenset[str], missing: list[str] | None = None
) -> bool:
    """Report whether an entity reference is in known or in the graph, or record it in missing when that is given.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eid (str): the entity reference.
    @param known (set[str] | frozenset[str]): entity ids that count as present; a set gains each one found stored.
    @param missing (list[str] | None): receives each absent reference once, which then counts as present.
    @return (bool): True when the reference is present or recorded in missing.
    """
    if not isinstance(eid, str):
        raise ValidationError(f"entity reference must be a string id, got {type_name(eid)}")
    if _has_control(eid):
        raise ValidationError("entity reference cannot contain control or surrogate characters")
    if eid in known or (missing is not None and eid in missing):
        return True
    present = await runner.node_exists(ns, L_ENTITY, eid)
    if present and isinstance(known, set):
        known.add(eid)
    if present or missing is None:
        return present
    placeholder_identity(eid)
    missing.append(eid)
    return True


def _unchecked(eid: object, known: set[str]) -> TypeGuard[str]:
    """Tell whether an entity reference is a clean string id not yet known present.

    @param eid (object): the entity reference.
    @param known (set[str]): entity ids known present.
    @return (bool): True when the store would be asked about it.
    """
    return isinstance(eid, str) and eid not in known and not _has_control(eid)


async def _prefetch_endpoints(
    probe: Callable[..., Any], ns: str, relations: list[RelationInput], start: int, known: set[str]
) -> tuple[int, Callable[..., Any] | None]:
    """Ask the store once which unchecked endpoints of the next relations exist, adding the present ones to known.

    @param probe (Callable[..., Any]): the store's nodes_exist.
    @param ns (str): namespace.
    @param relations (list[RelationInput]): the relations being validated.
    @param start (int): the index of the first relation to look ahead from.
    @param known (set[str]): entity ids known present; updated in place.
    @return (tuple[int, Callable[..., Any] | None]): the index after the relations covered, and the probe to use
    """
    batch: dict[str, None] = {}
    end = start
    while end < len(relations) and len(batch) <= _EXISTS_BATCH - 2:
        for eid in (relations[end].from_entity, relations[end].to_entity):
            if _unchecked(eid, known):
                batch[eid] = None
        end += 1
    if not batch:
        return end, probe
    try:
        present = await probe(ns, L_ENTITY, list(batch))
    except Exception as exc:  # noqa: BLE001
        _log.debug("batch endpoint lookup failed, so endpoints are checked one at a time: %s", error_reason(exc))
        return end, None
    known.update(eid for eid in batch if eid in present)
    return end, probe


async def _require_endpoints(
    runner: GraphPrimitives,
    ns: str,
    from_id: str,
    to_id: str,
    hint: str,
) -> None:
    """Raise a ValidationError naming each relation endpoint that is not in the graph.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param from_id (str): the source entity id.
    @param to_id (str): the destination entity id.
    @param hint (str): the advice appended to the error.
    @return (None): nothing; raises ValidationError when an endpoint is missing.
    """
    absent = [
        f"{end}={eid!r}"
        for end, eid in (("from", from_id), ("to", to_id))
        if not await _entity_known(runner, ns, eid, frozenset())
    ]
    if absent:
        raise ValidationError(
            f"relation endpoint{'s' if len(absent) > 1 else ''} not found ({', '.join(absent)}); {hint}",
            code="unknown_reference",
        )


async def _require_entity(
    runner: GraphPrimitives,
    ns: str,
    eid: str | None,
    context: str,
) -> None:
    """Raise a ValidationError when an optional entity reference is not in the graph.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eid (str | None): the entity reference, or None to skip.
    @param context (str): what holds the reference, named in the error.
    @return (None): nothing; raises ValidationError when the reference is unknown.
    """
    if eid is not None and not await _entity_known(runner, ns, eid, frozenset()):
        raise ValidationError(f"{context} references unknown entity {eid!r}", code="unknown_reference")


async def _require_preference_refs(
    runner: GraphPrimitives,
    ns: str,
    value_entity: str,
    about_entity: str | None,
) -> None:
    """Raise a ValidationError when a preference's value or about entity is not in the graph.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param value_entity (str): the preferred entity.
    @param about_entity (str | None): the entity the preference is about, if any.
    @return (None): nothing; raises ValidationError naming every unknown reference, at the first one's field.
    """
    refs = (("value_entity", "preference", value_entity), ("about_entity", "preference about_entity", about_entity))
    unknown = [
        (field, f"{context} references unknown entity {eid!r}")
        for field, context, eid in refs
        if eid is not None and not await _entity_known(runner, ns, eid, frozenset())
    ]
    if unknown:
        raise ValidationError("; ".join(text for _, text in unknown), code="unknown_reference", field=unknown[0][0])


async def _require_trace_refs(
    runner: GraphPrimitives,
    ns: str,
    actor_entity: str | None,
    outcome_entity: str | None,
    alternative_entities: Iterable[str],
) -> None:
    """Raise a ValidationError when a decision's actor, outcome, or alternative is not in the graph.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param actor_entity (str | None): the actor, if any.
    @param outcome_entity (str | None): the outcome, if any.
    @param alternative_entities (Iterable[str]): the alternatives.
    @return (None): nothing; raises ValidationError on an unknown reference.
    """
    await _require_entity(runner, ns, actor_entity, "decision actor_entity")
    await _require_entity(runner, ns, outcome_entity, "decision outcome_entity")
    for alt in alternative_entities:
        await _require_entity(runner, ns, alt, "decision alternative_entity")


def _canonical_refs(facts: Extraction) -> Extraction:
    """Canonicalise every explicit entity id and entity reference in facts with canonical_entity_id.

    @param facts (Extraction): the facts, with list collections.
    @return (Extraction): a copy whose entity ids and references are canonical.
    """
    c = _ids._canonical_id

    def alternatives(dec: DecisionTraceInput) -> list[Any]:
        items = dec.alternative_entities
        return [c(a) for a in items] if isinstance(items, list | tuple) else items

    return facts.model_copy(
        update={
            "entities": [e.model_copy(update={"id": c(e.id)}) for e in facts.entities],
            "relations": [
                r.model_copy(update={"from_entity": c(r.from_entity), "to_entity": c(r.to_entity)})
                for r in facts.relations
            ],
            "preferences": [
                p.model_copy(
                    update={
                        "subject_entity": c(p.subject_entity),
                        "value_entity": c(p.value_entity),
                        "about_entity": c(p.about_entity),
                    }
                )
                for p in facts.preferences
            ],
            "decisions": [
                d.model_copy(
                    update={
                        "actor_entity": c(d.actor_entity),
                        "outcome_entity": c(d.outcome_entity),
                        "alternative_entities": alternatives(d),
                    }
                )
                for d in facts.decisions
            ],
        }
    )


_LISTED_REFS = 20


async def validate_facts(
    runner: GraphPrimitives,
    ns: str,
    facts: Extraction,
    rewrite: Callable[[Extraction], Awaitable[Extraction]] | None = None,
    placeholders: list[str] | None = None,
    owned: bool = False,
) -> Extraction:
    """Check every reference in facts before any write so a bad reference fails atomically.

    Explicit entity ids and entity references are canonicalized first (see canonical_entity_id), and entity
    identities checked, before the rewrite.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param facts (Extraction): the facts whose references are checked.
    @param rewrite (Callable[[Extraction], Awaitable[Extraction]] | None): applied after id canonicalization and
        before the reference checks, such as the schema's type alias canonicalization, so references in either form
        resolve.
    @param placeholders (list[str] | None): receives each entity reference that is neither in the facts nor in the
        graph, in the order first seen, instead of failing on it; None to fail.
    @param owned (bool): the caller built the facts with canonical ids for this call alone, so they need no copy.
    @return (Extraction): the facts with canonical entity ids; raises ValidationError naming every unresolved
        reference with its row.
    """
    for name, collection in (
        ("entities", facts.entities),
        ("relations", facts.relations),
        ("preferences", facts.preferences),
        ("decisions", facts.decisions),
    ):
        if not isinstance(collection, list | tuple):
            raise ValidationError(f"facts {name} must be a list, got {type_name(collection)}")
    if not owned:
        facts = _canonical_refs(facts)
    entity_ids: list[str] = []
    for i, ent in enumerate(facts.entities):
        await take_turn()
        try:
            eid = ent.id or _ids.entity_id(ent.type, ent.name)
            _validate_entity_identity(eid, ent.type, ent.name)
            entity_ids.append(eid)
        except ValidationError as exc:
            raise _entity_error(exc, i, ent.type, ent.name) from None
    if rewrite is not None:
        facts = await rewrite(facts)
        entity_ids = [ent.id or _ids.entity_id(ent.type, ent.name) for ent in facts.entities]
    for i, (eid, ent) in enumerate(zip(entity_ids, facts.entities, strict=True)):
        try:
            _require_id_matches_type(eid, ent.type)
        except ValidationError as exc:
            raise _entity_error(exc, i, ent.type, ent.name) from None
    entities = set(entity_ids)
    relations = {rel.id or _ids.relation_id(rel.from_entity, rel.type, rel.to_entity) for rel in facts.relations}

    for item in (*facts.entities, *facts.relations, *facts.preferences):
        await take_turn()
        if item.properties is None:
            raise ValidationError("properties must be a mapping, got NoneType")
        item.properties = _require_json_mapping("properties", item.properties)
    for ent in facts.entities:
        _require_str_mapping("external_ids", ent.external_ids)
        _require_list("entity aliases", ent.aliases)

    unknown: list[str] = []

    async def check(path: str, eid: str | None) -> None:
        if eid is not None and not await _entity_known(runner, ns, eid, entities, placeholders):
            unknown.append(f"{path}={eid!r}")

    probe = getattr(runner, "nodes_exist", None)
    window = 0
    for at, rel in enumerate(facts.relations):
        await take_turn()
        _validate_own_id("relation", rel.id)
        _require_datetime("relation event_time", rel.event_time)
        _reject_reserved_rel_type(_ids.normalize_rel_type(rel.type), rel.type)
        if not isinstance(rel.evidence, list | tuple):
            raise ValidationError(f"relation evidence must be a list, got {type_name(rel.evidence)}")
        for ev in rel.evidence:
            _require_clean_evidence(ev)
        if (
            probe is not None
            and at >= window
            and (_unchecked(rel.from_entity, entities) or _unchecked(rel.to_entity, entities))
        ):
            window, probe = await _prefetch_endpoints(probe, ns, facts.relations, at, entities)
        if all(isinstance(eid, str) and eid in entities for eid in (rel.from_entity, rel.to_entity)):
            continue
        await check(f"relations[{at}].from_entity", rel.from_entity)
        await check(f"relations[{at}].to_entity", rel.to_entity)

    refs = [eid for p in facts.preferences for eid in (p.subject_entity, p.value_entity, p.about_entity)]
    entities |= await _existing(runner, ns, L_ENTITY, [eid for eid in refs if _unchecked(eid, entities)])
    for at, pref in enumerate(facts.preferences):
        _validate_own_id("preference", pref.id)
        _require_datetime("preference event_time", pref.event_time)
        _require_choice("preference stance", pref.stance, _STANCES, attach=True)
        _require_text("preference key", pref.key)
        _validate_strength(pref.strength)
        for field in ("subject_entity", "value_entity", "about_entity"):
            await check(f"preferences[{at}].{field}", getattr(pref, field))

    for at, dec in enumerate(facts.decisions):
        _validate_own_id("decision", dec.id)
        _require_datetime("decision event_time", dec.event_time)
        if dec.status is not None:
            _require_choice("decision status", dec.status, _STATUSES)
        _require_text("decision title", dec.title)
        _require_optional_text("decision summary", dec.summary, lines=True)
        _require_optional_text("decision rationale", dec.rationale, lines=True)
        _require_list("decision steps", dec.steps)
        _require_list("decision alternative_entities", dec.alternative_entities)
        named = _dedup_list(rel_id for rel_id in dec.steps if rel_id not in relations)
        stored = await _relation_versions(runner, ns, named)
        for step, rel_id in enumerate(dec.steps):
            if rel_id not in relations and rel_id not in stored:
                unknown.append(f"decisions[{at}].steps[{step}]={rel_id!r}")
        await check(f"decisions[{at}].actor_entity", dec.actor_entity)
        await check(f"decisions[{at}].outcome_entity", dec.outcome_entity)
        for alt, eid in enumerate(dec.alternative_entities):
            await check(f"decisions[{at}].alternative_entities[{alt}]", eid)
    if unknown:
        more = f", and {len(unknown) - _LISTED_REFS} more" if len(unknown) > _LISTED_REFS else ""
        raise ValidationError(
            f"unknown references ({', '.join(unknown[:_LISTED_REFS])}{more}); entity references must be entity ids "
            "('type:name') or {type, name} objects naming an entity in these facts or already in the graph, and "
            "placeholders stores a placeholder for each missing entity instead",
            code="unknown_reference",
            field=unknown[0].split("=", 1)[0],
        )
    return facts


_SUGGEST_SCAN = 500


def _stored_kept(kind: str, oid: str, fields: Iterable[str]) -> InsertWarning:
    """The insert warning for a record that kept its values because it changed after the facts were exported.

    @param kind (str): "entity", "relation", "preference", or "decision".
    @param oid (str): the record's id.
    @param fields (Iterable[str]): the fields the facts give another value.
    @return (InsertWarning): a "stored_kept" warning.
    """
    message = f"{kind} {oid} was written after these facts were exported, so it keeps its stored {', '.join(fields)}"
    return InsertWarning(code="stored_kept", message=message)


def _newer_edge(kind: str, prev: Relation | Preference, at: datetime) -> tuple[bool, InsertWarning | None]:
    """Whether a relation or preference changed after an export, with the warning when it was retired since.

    @param kind (str): "relation" or "preference".
    @param prev (Relation | Preference): the newest stored version.
    @param at (datetime): when the facts were exported.
    @return (tuple[bool, InsertWarning | None]): whether it changed since, and the warning for a retired one.
    """
    if not prev.is_current and prev.invalidated_known_at is not None and aware(prev.invalidated_known_at) > at:
        message = f"{kind} {prev.id} was retired after these facts were exported, so it stays retired"
        return True, InsertWarning(code="stored_kept", message=message)
    return prev.is_current and aware(prev.created_at) > at, None


async def keep_newer(
    runner: GraphPrimitives,
    ns: str,
    facts: Extraction,
    default_event_time: datetime | None = None,
    caps: Mapping[str, RelationCap] | None = None,
) -> tuple[Extraction, list[InsertWarning], datetime | None]:
    """Take out of exported facts what would undo a later write to an entity, relation, or preference.

    A record written since the export keeps its stored values, and one retired since is left out. The locks the writes
    of these facts take are held before anything is read, entities first. Decisions are checked as they are written
    (see keep_decision).

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param facts (Extraction): the validated facts, with canonical entity ids.
    @param default_event_time (datetime | None): the insert's event time, given to every item without one but a kept
        one, whose stored version may have none on purpose.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @return (tuple[Extraction, list[InsertWarning], datetime | None]): the facts to write, a "stored_kept" warning per
        record whose stored values differ, and the event time left to apply; facts with no exported_at come back
        unchanged.
    """
    if facts.exported_at is None:
        return facts, [], default_event_time
    at = aware(facts.exported_at)
    found: list[InsertWarning] = []
    keyed = [(ent.id or _ids.entity_id(ent.type, ent.name), ent) for ent in facts.entities]
    ends = [(_ids.normalize_rel_type(r.type), r.from_entity, r.to_entity) for r in facts.relations]
    await _lock_nodes(runner, ns, L_ENTITY, sorted({*(e for e, _ in keyed), *_relation_lock_ids(caps, ends)}))
    await _lock_nodes(runner, ns, L_PROFILE, sorted({_ids.profile_id(p.subject_entity) for p in facts.preferences}))
    nodes = await _nodes_by_id(runner, ns, L_ENTITY, _dedup_list(eid for eid, _ in keyed))
    entities = []
    for eid, ent in keyed:
        held = decode_entity(nodes[eid]) if eid in nodes else None
        if held is None or held.placeholder or aware(held.updated_at) <= at:
            entities.append(ent)
            continue
        merged = {
            "aliases": _alias_list(held.name, [*held.aliases, *ent.aliases, ent.name]),
            "external_ids": {**held.external_ids, **ent.external_ids},
            "properties": _overlay_props(held.properties, ent.properties),
        }
        if differ := [name for name, value in merged.items() if not _json_equal(value, getattr(held, name))]:
            found.append(_stored_kept("entity", eid, differ))
        kept = {"id": eid, "name": held.name, "aliases": [], "external_ids": {}, "properties": {}}
        entities.append(ent.model_copy(update=kept))

    pairs = [(r.id or _ids.relation_id(r.from_entity, r.type, r.to_entity), r) for r in facts.relations]
    edges = await _current_relations(runner, ns, pairs)
    relations = []
    for rid, rel in pairs:
        prev = _relation_of(edges[rid]) if rid in edges else None
        newer, retired = (False, None) if prev is None else _newer_edge("relation", prev, at)
        if retired is not None:
            found.append(retired)
            continue
        if prev is not None and newer:
            differ = (
                [] if _json_equal(_merge_props(prev.properties, rel.properties), prev.properties) else ["properties"]
            )
            if rel.event_time is not None and to_iso(rel.event_time) != to_iso(prev.event_time):
                differ.append("event_time")
            if differ:
                found.append(_stored_kept("relation", rid, differ))
            rel = rel.model_copy(update={"properties": {}, "event_time": prev.event_time})
        elif rel.event_time is None:
            rel = rel.model_copy(update={"event_time": default_event_time})
        relations.append(rel)

    named = [
        (p.id or _ids.preference_id(p.subject_entity, p.stance, p.key, p.value_entity), p) for p in facts.preferences
    ]
    versions = await _relation_versions(runner, ns, _dedup_list(pid for pid, _ in named), "preference")
    preferences = []
    for pid, pref in named:
        base = _preference_of(max(versions[pid], key=_revision)) if pid in versions else None
        newer, retired = (False, None) if base is None else _newer_edge("preference", base, at)
        if retired is not None:
            found.append(retired)
            continue
        if base is not None and newer:
            differ = [
                name
                for name in ("strength", "about_entity")
                if getattr(pref, name) is not None and getattr(pref, name) != getattr(base, name)
            ]
            if not _json_equal(_merge_props(base.properties, pref.properties), base.properties):
                differ.append("properties")
            if pref.event_time is not None and to_iso(pref.event_time) != to_iso(base.event_time):
                differ.append("event_time")
            if differ:
                found.append(_stored_kept("preference", pid, differ))
            kept = {"strength": None, "about_entity": None, "properties": {}, "event_time": base.event_time}
            pref = pref.model_copy(update=kept)
        elif pref.event_time is None:
            pref = pref.model_copy(update={"event_time": default_event_time})
        preferences.append(pref)
    kept_facts = {"entities": entities, "relations": relations, "preferences": preferences}
    return facts.model_copy(update=kept_facts), found, None


def keep_decision(
    dec: DecisionTraceInput,
    stored: DecisionTrace | None,
    revived: bool,
    exported_at: datetime | None,
    adds_only: bool,
) -> tuple[DecisionTraceInput, list[InsertWarning]]:
    """Keep a stored decision's values over an insert that may not replace them.

    A decision written after the facts were exported keeps every field. Otherwise an insert that only adds may fill
    an empty field, and bring back a decision its sources dropped, but not change a value.

    @param dec (DecisionTraceInput): the decision to write, already merged over the stored one.
    @param stored (DecisionTrace | None): the trace as stored before the insert, or None when it is new.
    @param revived (bool): the stored trace was reversed only because its sources stopped stating it.
    @param exported_at (datetime | None): when the facts were exported, or None.
    @param adds_only (bool): the graph's inserts may not change a stored decision.
    @return (tuple[DecisionTraceInput, list[InsertWarning]]): the decision to write, with a "stored_kept" warning
        when a stored value was kept over another.
    """
    if stored is None:
        return dec, []
    newer = exported_at is not None and aware(stored.updated_at) > aware(exported_at)
    if not newer and not adds_only:
        return dec, []
    given = {
        "title": _ids.normalize_text(dec.title),
        "alternative_entities": _dedup_list(dec.alternative_entities),
        "event_time": dec.event_time and aware(dec.event_time),
    }
    held = {
        "title": stored.title,
        "steps": [s.relation_id for s in stored.steps],
        "actor_entity": stored.actor_entity,
        "summary": stored.summary,
        "rationale": stored.rationale,
        "outcome_entity": stored.outcome_entity,
        "alternative_entities": stored.alternative_entities,
        "status": stored.status,
        "event_time": stored.event_time and aware(stored.event_time),
    }
    if revived and not newer:
        del held["status"]
    kept = {
        name: value
        for name, value in held.items()
        if given.get(name, getattr(dec, name)) != value and (newer or value not in (None, []))
    }
    if not kept:
        return dec, []
    if newer:
        return dec.model_copy(update=kept), [_stored_kept("decision", stored.id, kept)]
    message = (
        f"decision {stored.id} keeps its stored {', '.join(kept)}, because the core tool profile cannot change a "
        "stored decision"
    )
    return dec.model_copy(update=kept), [InsertWarning(code="stored_kept", message=message)]


async def missing_entity(runner: GraphPrimitives, ns: str, eid: str) -> NotFoundError:
    """The error for an entity id that does not exist, naming the merge that absorbed it, else the closest id.

    @param runner (GraphPrimitives): the store.
    @param ns (str): namespace.
    @param eid (str): the missing entity id.
    @return (NotFoundError): the error, naming the namespace, and the survivor and merge id of a live merge that
        absorbed the id, or that it was deleted, or else the suggestion when an id is close.
    """

    async def held(label: str, field: str, **filters: Any) -> list[dict[str, Any]]:
        """Read the nodes that name the id, or none from a store that cannot."""
        try:
            return await _nodes_where(runner, ns, label, field, [eid], **filters)
        except StoreError:
            return []

    merges = await held(L_MERGE, "absorbed_id")
    live = sorted((m for m in merges if not m.get("reverted_at")), key=lambda m: (m["created_at"], m["id"]))
    if live:
        survivor, mid = live[-1]["survivor_id"], live[-1]["id"]
        message = f"Entity {eid!r} does not exist in namespace {ns!r}; it was merged into {survivor!r} by merge {mid}"
        return NotFoundError("Entity", eid, message, namespace=ns)
    if await held(L_TOMBSTONE, "target_id", equals={"kind": "entity"}):
        message = f"Entity {eid!r} does not exist in namespace {ns!r}; it was deleted"
        return NotFoundError("Entity", eid, message, namespace=ns)
    kind, _, name = eid.partition(":")
    ids: dict[str, None] = {}
    for stem in dict.fromkeys(f"{kind}:{part}" for part in (name[:-2], name[:1], "")):
        rows = await runner.match_nodes(ns, L_ENTITY, id_gt=stem, limit=_SUGGEST_SCAN)
        ids.update(dict.fromkeys(r["id"] for r in rows if r["id"].startswith(stem)))
    suggestion = suggest_key(eid, [i for i in ids if i != eid])
    return NotFoundError("Entity", eid, namespace=ns, suggestion=suggestion)


async def get_entity(runner: GraphPrimitives, ns: str, eid: str) -> Entity | None:
    """Fetch one entity by id, or None.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eid (str): entity id.
    @return (Entity | None): the entity, or None.
    """
    eid = _ids.canonical_entity_id(eid)
    props = await runner.get_node(ns, L_ENTITY, eid)
    return decode_entity(props) if props else None


async def get_entities(runner: GraphPrimitives, ns: str, eids: list[str]) -> list[Entity | None]:
    """Fetch many entities by id, a batch per query.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eids (list[str]): entity ids.
    @return (list[Entity | None]): each entity in the order given, or None where it is not stored.
    """
    eids = [_ids.canonical_entity_id(eid) for eid in eids]
    found = await _nodes_by_id(runner, ns, L_ENTITY, _dedup_list(eids))
    return [decode_entity(found[eid]) if eid in found else None for eid in eids]


async def preserve_entity_writes(
    runner: GraphPrimitives, ns: str, writes: Iterable[tuple[str, Mapping[str, Any]]], merges: list[dict] | None = None
) -> None:
    """Keep explicitly written fields out of live merges' removal sets. An alias a merge spells in another case is noted
    on the merge, so undoing it brings the written spelling back.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param writes (Iterable[tuple[str, Mapping[str, Any]]]): entity ids and explicitly written fields.
    @param merges (list[dict] | None): the merge rows whose survivor is one of the ids, when the caller read them.
    @return (None): nothing.
    """
    fields_by_id: dict[str, list[Mapping[str, Any]]] = {}
    for eid, fields in writes:
        fields_by_id.setdefault(eid, []).append(fields)
    rows = merges if merges is not None else await _nodes_where(runner, ns, L_MERGE, "survivor_id", list(fields_by_id))
    for row in rows:
        if row.get("reverted_at") is not None:
            continue
        props = dict(row)
        for fields in fields_by_id[row["survivor_id"]]:
            aliases = [_clean_text(a) for a in fields.get("aliases", ())]
            added = {casefold(a): a for a in _stored_json(props, "added_aliases_json", [], list)}
            if spelled := [a for a in aliases if added.get(casefold(a), a) != a]:
                held = _stored_json(props, "replaced_aliases_json", [], list)
                props["replaced_aliases_json"] = _dumps(_dedup_list([*held, *spelled]))
            for key, values in (
                ("aliases", aliases),
                ("properties", fields.get("properties", {})),
                ("external_ids", fields.get("external_ids", {})),
            ):
                column = f"added_{key}_json"
                props[column] = _dumps([v for v in _stored_json(props, column, [], list) if v not in values])
        if props != row:
            await runner.lock_node(ns, L_MERGE, row["id"])
            await runner.upsert_node(ns, L_MERGE, row["id"], props)


async def _lock_nodes(runner: GraphPrimitives, ns: str, label: str, ids: list[str]) -> None:
    """Acquire all supplied locks before any dependent reads.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param label (str): node label.
    @param ids (list[str]): ids in acquisition order.
    @return (None): nothing.
    """
    batch = getattr(runner, "lock_nodes", None)
    if len(ids) > 1 and callable(batch):
        await batch(ns, label, ids)
    else:
        for id in ids:
            await runner.lock_node(ns, label, id)


async def lock_keys(runner: GraphPrimitives, ns: str, keys: Iterable[str]) -> None:
    """Hold keys until the write commits, so transactional writers that share one run one after the other.

    An auto-commit store already runs one write at a time, so only a transactional store implements lock_keys.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param keys (Iterable[str]): the keys to hold.
    @return (None): nothing.
    """
    lock = getattr(runner, "lock_keys", None)
    wanted = sorted(set(keys))
    if callable(lock) and wanted:
        await lock(ns, wanted)


def alias_marks(node: Mapping[str, Any] | None) -> dict[str, Any]:
    """Read which aliases of a stored entity a source added, as the entity did not have them before.

    @param node (Mapping[str, Any] | None): the entity as stored, or None when it is not.
    @return (dict[str, Any]): own, the case-folded aliases, and merged, the marks each entity merged into it had, by
        merge id, which an unmerge gives back.
    """
    return _stored_json(node or {}, "source_aliases_json", {}, dict)


def _folded(aliases: Iterable[str]) -> set[str]:
    """The case-folded forms of some aliases, cleaned as they are stored."""
    return {casefold(_clean_text(a)) for a in aliases}


def _join_marks(held: Mapping[str, Any], more: Mapping[str, Any]) -> dict[str, Any]:
    """Both of two sets of alias marks."""
    merged = dict(held.get("merged", {}))
    for mid, marks in more.get("merged", {}).items():
        merged[mid] = _join_marks(merged.get(mid, {}), marks)
    return {"own": sorted({*held.get("own", ()), *more.get("own", ())}), "merged": merged}


def _trim_marks(marks: Mapping[str, Any], gone: Collection[str]) -> dict[str, Any]:
    """Alias marks without those of some case-folded aliases, the merged ones included."""
    merged = {mid: _trim_marks(brought, gone) for mid, brought in marks.get("merged", {}).items()}
    return {"own": [a for a in marks.get("own", ()) if a not in gone], "merged": merged}


def _marks_props(node: Mapping[str, Any] | None, marks: Mapping[str, Any], aliases: Iterable[str]) -> dict[str, Any]:
    """The property that stores an entity's alias marks, without those of an alias it no longer has.

    @param node (Mapping[str, Any] | None): the entity as stored, or None when it is not.
    @param marks (Mapping[str, Any]): the marks.
    @param aliases (Iterable[str]): the aliases the entity is written with.
    @return (dict[str, Any]): source_aliases_json, None when nothing is marked any more, or nothing.
    """
    has = _folded(aliases)
    merged = {mid: brought for mid, brought in marks.get("merged", {}).items() if any(brought.values())}
    left = {"own": [a for a in marks.get("own", ()) if a in has], "merged": merged}
    if left["own"] or left["merged"]:
        return {"source_aliases_json": _dumps(left)}
    return {"source_aliases_json": None} if alias_marks(node) else {}


async def forget_merge_marks(runner: GraphPrimitives, ns: str, eid: str, merge_id: str) -> None:
    """Take the marks of a merge that was undone off its survivor."""
    node = await runner.get_node(ns, L_ENTITY, eid)
    marks = alias_marks(node)
    if node is not None and marks.get("merged", {}).pop(merge_id, None) is not None:
        props = {**node, **_marks_props(node, marks, node.get("aliases") or [])}
        await runner.upsert_nodes(ns, L_ENTITY, [(eid, props)], extra_label=node["type"])


async def drop_withdrawn_aliases(
    runner: GraphPrimitives,
    ns: str,
    ids: Iterable[str],
    known: datetime,
    versions: Iterable[tuple[str, dict]] = (),
    keep: Collection[str] = (),
    undone: str | None = None,
) -> dict[str, Entity]:
    """Take off entities the aliases a source added that no current source states. The names and aliases of an entity
    merged into one stay on it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param ids (Iterable[str]): the ids to check; those that are no entity with a marked alias are passed over.
    @param known (datetime): the timestamp of the write.
    @param versions (Iterable[tuple[str, dict]]): source versions this write changes but has not stored yet.
    @param keep (Collection[str]): entities that keep their aliases for good, since a dropped item may state them.
    @param undone (str | None): a merge being undone, which no longer counts.
    @return (dict[str, Entity]): each entity that lost an alias, by id.
    """
    nodes = await _nodes_by_id(runner, ns, L_ENTITY, sorted(set(ids)))
    eids = [eid for eid, node in nodes.items() if alias_marks(node).get("own")]
    if not eids:
        return {}
    await _lock_nodes(runner, ns, L_ENTITY, eids)
    nodes = await _nodes_by_id(runner, ns, L_ENTITY, eids)
    rows = await _nodes_where(runner, ns, L_EVIDENCE, "target_id", eids)
    current = {**await _evidence_versions(runner, ns, rows), **dict(versions)}
    kept: dict[str, set[str]] = {}
    for row in rows:
        if not current.get(row.get("source_version") or "", {}).get("replaced_by"):
            kept.setdefault(row["target_id"], set()).update(_folded(evidence_values(row).get("aliases", [])))
    for merge in await _nodes_where(runner, ns, L_MERGE, "survivor_id", eids):
        if merge.get("reverted_at") is None and merge["id"] != undone:
            absorbed = _stored_json(merge, "absorbed_json", {}, dict)
            names = _folded([absorbed.get("name") or "", *(absorbed.get("aliases") or [])])
            kept.setdefault(merge["survivor_id"], set()).update(names)
    changed: dict[str, Entity] = {}
    by_type: dict[str, list[tuple[str, dict]]] = {}
    for eid, node in nodes.items():
        marks = alias_marks(node)
        gone = set(marks.get("own", ())) - kept.get(eid, set())
        if not gone:
            continue
        had = node.get("aliases") or []
        aliases = had if eid in keep else [a for a in had if casefold(a) not in gone]
        own = [a for a in marks["own"] if a not in gone]
        props = {**node, "aliases": aliases, **_marks_props(node, {**marks, "own": own}, aliases)}
        if len(aliases) != len(had):
            props["updated_at"] = to_iso(known)
            changed[eid] = decode_entity(props)
        by_type.setdefault(node["type"], []).append((eid, props))
    for etype, group in by_type.items():
        for batch in _batches(group):
            await runner.upsert_nodes(ns, L_ENTITY, batch, extra_label=etype)
    return changed


async def upsert_entities(
    runner: GraphPrimitives,
    ns: str,
    ents: list[EntityInput],
    *,
    evidence: list[Evidence],
    created_at: datetime,
    schema_types: Collection[str] = (),
    via: Mapping[str, Sequence[Iterable[str]]] | None = None,
    values: Mapping[str, Sequence[Mapping[str, Any]]] | None = None,
    moving: bool = False,
    marks: Mapping[str, Mapping[str, Any]] | None = None,
    sourced: bool | None = None,
    first: bool = False,
    evidence_first: bool = False,
    exported_at: datetime | None = None,
) -> list[Entity]:
    """Insert-semantics upsert of many entities: keep stored names, record new surface forms as aliases, merge the rest.

    A stored placeholder takes the input's type, name, aliases, external ids, and properties, and loses its mark.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param ents (list[EntityInput]): entities to upsert, in order.
    @param evidence (list[Evidence]): evidence recorded for every entity.
    @param created_at (datetime): timestamp for created and updated fields.
    @param schema_types (Collection[str]): the schema's entity type names, which a stored entity's type may adopt.
    @param via (Mapping[str, Sequence[Iterable[str]]] | None): the statements behind each record of each entity's
        evidence (see evidence_via), by entity id; an entity not listed, or None, records direct statements.
    @param values (Mapping[str, Sequence[Mapping[str, Any]]] | None): the stated values of each record of each
        entity's evidence (see stated_values), by entity id; an entity not listed, or None, records the input's own.
    @param moving (bool): the evidence moves from another entity (see _plan_evidence).
    @param marks (Mapping[str, Mapping[str, Any]] | None): alias marks to add to each entity (see alias_marks), by id.
    @param sourced (bool | None): True marks the aliases an entity did not have yet as added by a source, False is a
        write by hand, which takes the marks off the aliases it gives, and None leaves them.
    @param first (bool): the evidence is from a source with none stored, so it is not looked for, and the caller reads
        no returned entity, so none is decoded.
    @param evidence_first (bool): write the evidence before the entities (see upsert_relations).
    @param exported_at (datetime | None): when the facts were exported, or None for ordinary property updates.
    @return (list[Entity]): each input's stored entity, in input order, or none when first.
    """
    merge = _overlay_props if exported_at is not None else _merge_props
    by_hand = sourced is False and exported_at is None
    keyed = []
    stated: dict[str, dict[str, Any]] = {}
    for ent in ents:
        await take_turn()
        etype = _clean_text(ent.type)
        ename = _clean_text(ent.name)
        eid = ent.id or _ids.entity_id(etype, ename)
        _validate_entity_identity(eid, etype, ename)
        keyed.append((eid, etype, ename, ent))
        statement = {"properties": merge(None, ent.properties), "aliases": [*ent.aliases, ename]}
        stated[eid] = _add_values(stated.get(eid, {}), statement)
    eids = _dedup_list(eid for eid, *_ in keyed)
    await _lock_nodes(runner, ns, L_ENTITY, eids)
    raw = await _nodes_by_id(runner, ns, L_ENTITY, eids)
    stored = {eid: decode_entity(p) for eid, p in raw.items()}
    given = {eid: set[str]() for eid in eids}
    for eid, _, ename, ent in keyed:
        given[eid] |= _folded([*ent.aliases, ename])
    held_marks = {eid: alias_marks(node) for eid, node in raw.items()}
    if sourced is False:
        held_marks = {eid: _trim_marks(held, given[eid]) if held else held for eid, held in held_marks.items()}
    records, counts = await _plan_evidence(
        runner,
        ns,
        [(eid, ev) for eid in eids for ev in evidence],
        new_targets=set(eids) - set(stored),
        via=None
        if via is None
        else [list(via[eid][i]) if eid in via else [DIRECT] for eid in eids for i in range(len(evidence))],
        held={eid: e.source_count for eid, e in stored.items()},
        stored_props={eid: p for eid, p in raw.items() if not stored[eid].placeholder},
        values=[
            values[eid][i] if values is not None and eid in values else stated[eid]
            for eid in eids
            for i in range(len(evidence))
        ],
        moving=moving,
        at=created_at,
        current=stored,
        first=first,
    )

    current: dict[str, Entity] = dict(stored)
    writes: dict[str, dict] = {}
    out: list[Entity] = []
    for eid, etype, ename, ent in keyed:
        await take_turn()
        prev = current.get(eid)
        sources = counts.pop(eid, prev.source_count if prev is not None else 0)
        if prev is None or prev.placeholder:
            merged_properties = merge(None, ent.properties)
            props = encode_entity_props(
                ns=ns,
                id=eid,
                type=etype,
                name=ename,
                aliases=_alias_list(ename, ent.aliases),
                external_ids=dict(ent.external_ids),
                properties=merged_properties,
                source_count=sources,
                created_at=created_at if prev is None else prev.created_at,
                updated_at=created_at,
                relevance=None if prev is None else prev.relevance,
                relevance_at=None if prev is None else prev.relevance_at,
            ) | property_history(raw.get(eid), merged_properties, created_at, by_hand)
        else:
            if etype not in schema_types:
                etype = prev.type
            name = _clean_text(prev.name) or ename
            merged_aliases = _alias_list(name, [*prev.aliases, *ent.aliases, ename])
            merged_external = {**prev.external_ids, **ent.external_ids}
            merged_properties = merge(prev.properties, ent.properties)
            if (
                etype == prev.type
                and name == prev.name
                and merged_aliases == prev.aliases
                and merged_external == prev.external_ids
                and _json_equal(merged_properties, prev.properties)
                and sources == prev.source_count
            ):
                if eid not in writes and (held_marks.get(eid) or eid in (marks or {})):
                    writes[eid] = dict(raw[eid])
                out.append(prev)
                continue
            props = encode_entity_props(
                ns=ns,
                id=eid,
                type=etype,
                name=name,
                aliases=merged_aliases,
                external_ids=merged_external,
                properties=merged_properties,
                source_count=sources,
                created_at=prev.created_at,
                updated_at=created_at,
                relevance=prev.relevance,
                relevance_at=prev.relevance_at,
            ) | property_history(raw.get(eid), merged_properties, created_at, by_hand)
        writes[eid] = props
        if not first or len(eids) < len(keyed):
            current[eid] = decode_entity(props)
            out.append(current[eid])

    for eid, props in writes.items():
        if eid in stored and stored[eid].placeholder:
            props.update(placeholder=None, **move_marks(raw[eid]))
        prev = stored.get(eid)
        had = [props["name"]] if prev is None or prev.placeholder else [prev.name, *prev.aliases]
        more = (marks or {}).get(eid, {})
        held = held_marks.get(eid, {})
        if moving:
            for mid in held.get("merged", {}).keys() & more.get("merged", {}).keys():
                held["merged"][mid] = _trim_marks(held["merged"][mid], given[eid])
        held = _join_marks(held, more)
        if sourced:
            held = _join_marks(held, {"own": _folded(props["aliases"]) - _folded(had)})
        elif moving:
            brought = {a for m in more.get("merged", {}).values() for a in m.get("own", ())}
            held["own"] = [a for a in held["own"] if a in brought or a not in given[eid]]
        props.update(_marks_props(raw.get(eid), held, props["aliases"]))
    writes = {eid: props for eid, props in writes.items() if props != raw.get(eid)}
    await _precheck_nodes(runner, ns, L_ENTITY, list(writes.items()))
    for eid, props in writes.items():
        if eid in stored and props["type"] != stored[eid].type:
            await runner.remove_node_label(ns, L_ENTITY, eid, stored[eid].type)
    records = await _write_hand(runner, ns, records, created_at, evidence_first)
    by_type: dict[str, list[tuple[str, dict]]] = {}
    for eid, props in writes.items():
        by_type.setdefault(props["type"], []).append((eid, props))
    typed = getattr(runner, "upsert_typed_nodes", None)
    fresh = getattr(runner, "upsert_new_nodes", None)
    if typed is not None:
        await typed(ns, L_ENTITY, by_type)
        by_type = {}
    for etype, rows in by_type.items():
        new = fresh is not None and stored.keys().isdisjoint(eid for eid, _ in rows)
        await (fresh if new else runner.upsert_nodes)(ns, L_ENTITY, rows, extra_label=etype)
    await _write_evidence(runner, ns, records, created_at)
    return [] if first else out


def placeholder_warning(entity: Entity) -> InsertWarning:
    """The insert warning that reports a placeholder written for a reference the graph did not hold.

    @param entity (Entity): the placeholder.
    @return (InsertWarning): a "placeholder_created" warning naming its id.
    """
    return InsertWarning(
        code="placeholder_created",
        message=f"entity {entity.id!r} is not in the graph yet; stored a placeholder until an entity with this id is "
        "inserted",
    )


_FOLD_ADVICE = {"entity": "later properties win", "relation": "give each row its own id to keep them apart"}


def fold_warning(kind: str, key: str, count: int) -> InsertWarning:
    """The insert warning that reports rows of one call that share an id and were stored as one.

    @param kind (str): "entity" or "relation".
    @param key (str): the shared id.
    @param count (int): how many rows share it.
    @return (InsertWarning): a "rows_folded" warning naming the row count, the id, and how such rows are kept apart.
    """
    return InsertWarning(
        code="rows_folded",
        message=f"{count} {kind} rows share id {key!r} and were stored as one; {_FOLD_ADVICE[kind]}",
    )


def dated(facts: Extraction, at: datetime | None) -> Extraction:
    """Give the relations that name no event time the insert's.

    @param facts (Extraction): the facts.
    @param at (datetime | None): the insert's event time, or None for none.
    @return (Extraction): the facts, or a copy with the time set.
    """
    if at is None:
        return facts
    relations = [r if r.event_time is not None else r.model_copy(update={"event_time": at}) for r in facts.relations]
    return facts.model_copy(update={"relations": relations})


def folded_warnings(facts: Extraction) -> list[InsertWarning]:
    """The insert warnings that report differing entity or relation rows of one call that share an id.

    @param facts (Extraction): the validated facts, with canonical entity ids.
    @return (list[InsertWarning]): a "rows_folded" warning per shared id whose rows differ in more than their
        evidence, which is joined, with booleans distinct from numbers, entities first, in first-appearance order.
    """
    warnings = []
    for kind, keyed in (
        ("entity", [(ent.id or _ids.entity_id(ent.type, ent.name), ent) for ent in facts.entities]),
        (
            "relation",
            [(rel.id or _ids.relation_id(rel.from_entity, rel.type, rel.to_entity), rel) for rel in facts.relations],
        ),
    ):
        shared = {key for key, n in Counter(key for key, _ in keyed).items() if n > 1}
        groups: dict[str, list[Any]] = {}
        for key, row in keyed:
            if key in shared:
                groups.setdefault(key, []).append({**row.model_dump(exclude={"evidence"}), "id": key})
        warnings.extend(
            fold_warning(kind, key, len(rows))
            for key, rows in groups.items()
            if any(not _json_equal(row, rows[0]) for row in rows)
        )
    return warnings


async def upsert_placeholders(runner: GraphPrimitives, ns: str, eids: list[str], created_at: datetime) -> list[Entity]:
    """Store a placeholder entity, with no evidence, for each id the graph does not hold yet.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eids (list[str]): canonical entity ids; stored ones are left as they are.
    @param created_at (datetime): timestamp for created and updated fields.
    @return (list[Entity]): the placeholders written, in input order.
    """
    identities = {eid: placeholder_identity(eid) for eid in _dedup_list(eids)}
    await _lock_nodes(runner, ns, L_ENTITY, list(identities))
    stored = await _nodes_by_id(runner, ns, L_ENTITY, list(identities))
    rows = [
        (
            eid,
            encode_entity_props(
                ns=ns,
                id=eid,
                type=etype,
                name=name,
                aliases=[],
                external_ids={},
                properties={},
                source_count=0,
                created_at=created_at,
                updated_at=created_at,
                placeholder=True,
            ),
        )
        for eid, (etype, name) in identities.items()
        if eid not in stored
    ]
    await _precheck_nodes(runner, ns, L_ENTITY, rows)
    by_type: dict[str, list[tuple[str, dict]]] = {}
    for eid, props in rows:
        by_type.setdefault(props["type"], []).append((eid, props))
    for etype, typed in by_type.items():
        await runner.upsert_nodes(ns, L_ENTITY, typed, extra_label=etype)
    return [decode_entity(props) for _, props in rows]


async def create_entity(
    runner: GraphPrimitives,
    ns: str,
    *,
    name: str,
    type: str,
    id: str | None = None,
    aliases: list[str] | None = None,
    external_ids: dict[str, str] | None = None,
    properties: dict[str, Any] | None = None,
    schema_check: SchemaCheck | None = None,
) -> Entity:
    """Create one entity, failing if its id already exists unless it is a placeholder, which the entity replaces.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param name (str): entity name.
    @param type (str): entity type.
    @param id (str | None): explicit id, else derived.
    @param aliases (list[str] | None): aliases.
    @param external_ids (dict[str, str] | None): external ids.
    @param properties (dict[str, Any] | None): properties.
    @param schema_check (SchemaCheck | None): checks the entity against the schema before the write.
    @return (Entity): the created entity.
    """
    _require_text("entity type", type)
    _require_text("entity name", name)
    type = _clean_text(type)
    name = _clean_text(name)
    eid = _ids._canonical_id(id) or _ids.entity_id(type, name)
    _validate_entity_identity(eid, type, name)
    _require_id_matches_type(eid, type)
    if aliases is not None:
        _require_list("aliases", aliases)
    if external_ids is not None:
        _require_str_mapping("external_ids", external_ids)
    properties = _merge_props(None, _require_json_mapping("properties", properties))
    if schema_check is not None:
        subject = EntityInput(id=eid if id else None, type=type, name=name, properties=properties)
        await schema_check(runner, Extraction(entities=[subject]))
    await runner.lock_node(ns, L_ENTITY, eid)
    stored = await runner.get_node(ns, L_ENTITY, eid)
    held = decode_entity(stored) if stored else None
    if held is not None and not held.placeholder:
        same = "" if held.name == name else f" as {held.name!r}, which has the same id as {name!r}"
        raise ConflictError("Entity", eid, f"Entity {eid!r} already exists{same}")
    ts = now()
    props = encode_entity_props(
        ns=ns,
        id=eid,
        type=type,
        name=name,
        aliases=_alias_list(name, aliases or []),
        external_ids=dict(external_ids or {}),
        properties=properties,
        source_count=0,
        created_at=ts if held is None else held.created_at,
        updated_at=ts,
        relevance=None if held is None else held.relevance,
        relevance_at=None if held is None else held.relevance_at,
    )
    props["manual"] = True
    if stored and held is not None:
        props.update(placeholder=None, **move_marks(stored))
        await _precheck_nodes(runner, ns, L_ENTITY, [(eid, props)])
        if held.type != type:
            await runner.remove_node_label(ns, L_ENTITY, eid, held.type)
    await runner.upsert_node(ns, L_ENTITY, eid, props, extra_label=type)
    return decode_entity(props)


async def update_entity(
    runner: GraphPrimitives,
    ns: str,
    eid: str,
    *,
    schema_check: SchemaCheck | None = None,
    remove_external_ids: Iterable[str] = (),
    schema_types: Collection[str] = (),
    renamed: dict[str, str] | None = None,
    **fields: object,
) -> Entity:
    """Update an entity's fields, replacing scalars and merging collections.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eid (str): entity id.
    @param schema_check (SchemaCheck | None): checks the resulting entity against the schema before the write.
    @param remove_external_ids (Iterable[str]): external id keys to drop, used by unmerge.
    @param schema_types (Collection[str]): the schema's entity type names, which a case-only type change may adopt.
    @param renamed (dict[str, str] | None): filled with the new name of the entity when the update renames it.
    @param fields (object): fields to change (name, type, aliases, external_ids, properties).
    @return (Entity): the updated entity; raises ValidationError when no field is given.
    """
    check_options("entities.update", fields, _ENTITY_UPDATE_FIELDS)
    updated = await update_entities(
        runner,
        ns,
        [(eid, fields)],
        schema_check=schema_check,
        schema_types=schema_types,
        remove_external_ids=remove_external_ids,
        renamed=renamed,
    )
    return updated[0]


async def update_entities(
    runner: GraphPrimitives,
    ns: str,
    updates: list[tuple[str, dict[str, Any]]],
    *,
    schema_check: SchemaCheck | None = None,
    schema_types: Collection[str] = (),
    remove_external_ids: Iterable[str] = (),
    renamed: dict[str, str] | None = None,
) -> list[Entity]:
    """Update many entities' fields, replacing scalars and merging collections, reading and writing in batches.

    Scalar fields (name, type) replace the stored value; collection fields (aliases, external_ids, properties) merge
    into what is already stored, so a partial update never silently drops keys. This matches insert, which merges.
    A type that differs from the stored one only in case or spacing keeps the stored type, unless it is a schema type
    name. A new name keeps the old one as an alias, so lookups by the old name still find the entity, unless the
    update removes it or the entity is a placeholder. Every id is read and every field checked before anything is
    written.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param updates (list[tuple[str, dict[str, Any]]]): (entity id, fields) pairs, each id at most once; the fields
        dicts are normalized in place.
    @param schema_check (SchemaCheck | None): checks the resulting entities against the schema before the write,
        given the stored entities too so only violations the updates introduce count.
    @param schema_types (Collection[str]): the schema's entity type names, which a case-only type change may adopt.
    @param remove_external_ids (Iterable[str]): external id keys to drop from every entity, used by unmerge.
    @param renamed (dict[str, str] | None): filled with the new name of each entity the updates rename, by id.
    @return (list[Entity]): the updated entities in the order given; raises ValidationError when one names no field.
    """
    for _, fields in updates:
        require_changes(fields)
    eids = [_ids.canonical_entity_id(eid) for eid, _ in updates]
    _require_distinct("entity", eids)
    read_stored = partial(_nodes_by_id, runner, ns, L_ENTITY, eids)
    merges = partial(_nodes_where, runner, ns, L_MERGE, "survivor_id", eids)
    refresh = getattr(runner, "lock_refreshes_reads", True)
    if refresh:
        stored = await read_stored()
    else:
        stored, merges = await _read_alongside(runner, read_stored, merges)
    for eid in eids:
        if eid not in stored:
            raise await missing_entity(runner, ns, eid)
    for _, fields in updates:
        for key in ("aliases", "remove_aliases", "remove_properties"):
            if key in fields:
                _require_list(key, fields[key])
        if "properties" in fields:
            fields["properties"] = _require_json_mapping("properties", fields["properties"])
        if "external_ids" in fields:
            _require_str_mapping("external_ids", fields["external_ids"])
        if "type" in fields:
            _require_text("entity type", fields["type"])
        if "name" in fields:
            _require_text("entity name", fields["name"])
    for eid in sorted(eids):
        await runner.lock_node(ns, L_ENTITY, eid)
    if refresh:
        stored, merges = await _read_alongside(runner, read_stored, merges)
        for eid in eids:
            if eid not in stored:
                raise TransientError(f"entity {eid!r} was changed concurrently; retry")
    existing = {eid: decode_entity(stored[eid]) for eid in eids}
    subjects, befores, rows, results = [], [], [], []
    renamed = {} if renamed is None else renamed
    renamed.clear()
    for eid, (_, fields) in zip(eids, updates, strict=True):
        old = existing[eid]
        new_type = _clean_text(fields["type"]) if "type" in fields else old.type
        if _ids.slug(new_type) != _ids.slug(old.type):
            raise ValidationError(
                f"type is part of the id {eid!r}; {RETYPE_HINT}",
                code="immutable_identity",
                field="type",
            )
        if new_type not in schema_types:
            new_type = old.type
        old_name = _clean_text(old.name)
        new_name = _clean_text(fields["name"]) if "name" in fields else old_name
        _validate_entity_identity(eid, new_type, new_name)
        if not old.placeholder and _ids.slug(new_name) != _ids.slug(old_name):
            renamed[eid] = new_name
        removed = {_clean_text(a) for a in fields.get("remove_aliases", ())}
        given = {casefold(_clean_text(a)) for a in (*old.aliases, *fields.get("aliases", ())) if isinstance(a, str)}
        kept = [old_name] if eid in renamed and casefold(old_name) not in given else []
        spelled = [a for a in map(_clean_text, (*old.aliases, *fields.get("aliases", ()), *kept)) if a not in removed]
        aliases = _alias_list(new_name, spelled)
        properties = _merge_props(old.properties, fields.get("properties"), fields.get("remove_properties", ()))
        marks = alias_marks(stored[eid])
        marks = _trim_marks(marks, _folded(fields.get("aliases", ()))) if marks else marks
        external_ids = {**old.external_ids, **fields.get("external_ids", {})}
        for key in remove_external_ids:
            external_ids.pop(key, None)
        subjects.append(EntityInput(id=eid, type=new_type, name=new_name, properties=properties))
        befores.append(EntityInput(id=eid, type=old.type, name=old.name, properties=old.properties))
        if (
            new_type == old.type
            and new_name == old.name
            and aliases == old.aliases
            and external_ids == old.external_ids
            and _json_equal(properties, old.properties)
        ):
            if marks != alias_marks(stored[eid]):
                rows.append((eid, {**stored[eid], **_marks_props(stored[eid], marks, aliases)}, new_type))
            results.append(old)
            continue
        ts = now()
        props = encode_entity_props(
            ns=ns,
            id=eid,
            type=new_type,
            name=new_name,
            aliases=aliases,
            external_ids=external_ids,
            properties=properties,
            source_count=old.source_count,
            created_at=old.created_at,
            updated_at=ts,
            relevance=old.relevance,
            relevance_at=old.relevance_at,
            placeholder=old.placeholder,
        ) | property_history(stored[eid], properties, ts, by_hand=True)
        props.update(_marks_props(stored[eid], marks, aliases))
        rows.append((eid, props, new_type))
        results.append(decode_entity(props))
    await _require_renames_uncertified(runner, ns, renamed)
    if schema_check is not None:
        await schema_check(runner, Extraction(entities=subjects), Extraction(entities=befores))
    writes = [(eid, fields) for eid, (_, fields) in zip(eids, updates, strict=True)]
    await preserve_entity_writes(runner, ns, writes, await merges())
    await _precheck_nodes(runner, ns, L_ENTITY, [(eid, props) for eid, props, _ in rows])
    by_type: dict[str, list[tuple[str, dict]]] = {}
    for eid, props, new_type in rows:
        if new_type != existing[eid].type:
            await runner.remove_node_label(ns, L_ENTITY, eid, existing[eid].type)
        by_type.setdefault(new_type, []).append((eid, props))
    for etype, group in by_type.items():
        for batch in _batches(group):
            await runner.upsert_nodes(ns, L_ENTITY, batch, extra_label=etype)
    await edit_hand(runner, ns, dict(writes))
    return results


async def _require_renames_uncertified(runner: GraphPrimitives, ns: str, renamed: Mapping[str, str]) -> None:
    """Refuse renaming an endpoint of a current certified relation, since the certification verified the old name.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param renamed (Mapping[str, str]): the new name of each renamed entity, by id.
    @return (None): nothing; raises ValidationError naming the first certified relation in id order.
    """
    edges = [
        e
        for side in ("from_in", "to_in")
        for e in await _edges_into(runner, ns, L_ENTITY, L_ENTITY, side, sorted(renamed), current_only=True)
        if _is_relation_type(e["type"]) and e["props"].get("certified_at")
    ]
    if edges:
        edge = min(edges, key=lambda e: e["props"]["id"])
        eid = edge["from_id"] if edge["from_id"] in renamed else edge["to_id"]
        raise ValidationError(
            f"relation {edge['props']['id']} is certified by {edge['props']['certified_by']!r}, and renaming {eid!r} "
            f"to {renamed[eid]!r} would change it",
            code="relation_certified",
            field="name",
        )


def _split_updates(updates: object) -> list[tuple[Any, dict[str, Any]]]:
    """Split a batch of updates into (id, fields) pairs, copying each update so the caller's mappings stay as given.

    @param updates (object): the batch, a list of mappings that each hold an id.
    @return (list[tuple[Any, dict[str, Any]]]): the id and the remaining fields of each update; raises
        ValidationError when the batch is not a list of mappings with an id.
    """
    if not isinstance(updates, list | tuple):
        raise ValidationError(f"updates must be a list of mappings, got {type_name(updates)}", field="updates")
    pairs = []
    for update in updates:
        if not isinstance(update, Mapping) or "id" not in update:
            raise ValidationError("each update must be a mapping with an id", field="updates")
        fields = dict(update)
        pairs.append((fields.pop("id"), fields))
    return pairs


def _require_distinct(kind: str, ids: list[str]) -> None:
    """Reject a batch that names the same record twice, since the second change would overwrite the first.

    @param kind (str): "entity" or "relation", for the error.
    @param ids (list[str]): the ids in the batch.
    @return (None): nothing; raises ValidationError naming the first repeated id.
    """
    seen: set[str] = set()
    for oid in ids:
        if oid in seen:
            raise ValidationError(f"{kind} {oid!r} appears more than once in the batch", field="id")
        seen.add(oid)


def _id_prefixes(types: Iterable[str]) -> list[tuple[str, bool]] | None:
    """The id prefixes an entity of one of these types can carry, since an entity id starts with its type's id form.

    Ids lowercase the type and the filter folds its case, so a prefix holds every lowercase spelling with the same case
    folding, such as straße: for strasse:.

    @param types (Iterable[str]): the types, cleaned.
    @return (list[tuple[str, bool]] | None): each prefix in order, True when it is a type's own id form; None when there
        are more than _TYPE_PREFIXES.
    """
    own = {_ids.slug(t) for t in types}
    found = set(own)
    for spelling in own:
        variants = unfold(casefold(spelling), _TYPE_PREFIXES)
        found |= variants or set()
        if variants is None or len(found) > _TYPE_PREFIXES:
            return None
    return sorted((f"{p}:", p in own) for p in found)


async def _read_prefixes(
    runner: GraphPrimitives,
    ns: str,
    equals: dict[str, Any],
    prefixes: list[tuple[str, bool]],
    after: str | None,
    want: int,
    keep: Callable[[dict], bool],
) -> list[dict]:
    """Read the entities whose id starts with one of some prefixes, in id order, until want of them pass keep.

    Each prefix is read from its first id on and stops at the first id past it. A prefix that is not a type's own id
    form rarely holds an entity, so its first read asks for one row; each further read asks for at least twice the
    rows of the last, so a filter that rejects most rows takes few reads.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param equals (dict[str, Any]): the exact property filters.
    @param prefixes (list[tuple[str, bool]]): the id prefixes in order, each True when it is a type's own id form.
    @param after (str | None): read only ids after this one.
    @param want (int): the most entities to return.
    @param keep (Callable[[dict], bool]): the filter an entity must pass.
    @return (list[dict]): the entities, in id order.
    """
    found: list[dict] = []
    for prefix, own in prefixes:
        if len(found) >= want:
            break
        if after is not None and after > prefix and not after.startswith(prefix):
            continue
        cursor = prefix if after is None else max(after, prefix)
        size = min(_BATCH, want - len(found)) if own else 1
        while True:
            rows = await runner.match_nodes(ns, L_ENTITY, equals=equals, id_gt=cursor, skip=0, limit=size)
            inside = [row for row in rows if row["id"].startswith(prefix)]
            found.extend(filter(keep, inside))
            if len(inside) < size or len(found) >= want:
                break
            cursor = inside[-1]["id"]
            size = min(_BATCH, max(want - len(found), 2 * size))
    return found


async def list_entities(
    runner: GraphPrimitives,
    ns: str,
    *,
    type: str | None,
    name: str | None,
    skip: int,
    limit: int,
    canonical: Callable[[str], str] | None = None,
    spellings: Callable[[str], list[str]] | None = None,
    after: str | None = None,
    placeholder: bool | None = None,
) -> list[Entity]:
    """List entities, optionally filtered by type, exact name, and placeholder mark.

    The type filter ignores letter case, as entity ids do, and compares every spelling with the stored type after
    canonical (the schema's alias canonicalization) when given. Stores match properties exactly, so a type filter
    reads only the ids that start with the id form of a type spelling that can match, and a placeholder filter alone
    reads entities in id order; both filter what they read here.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param type (str | None): type filter.
    @param name (str | None): exact name filter.
    @param skip (int): rows to skip.
    @param limit (int): maximum rows.
    @param canonical (Callable[[str], str] | None): maps a type to its schema type name, or None for no schema.
    @param spellings (Callable[[str], list[str]] | None): maps a type to every type a stored entity can carry and
        still match it, or None for the type alone.
    @param after (str | None): list only entities whose id sorts after this one, for keyset paging.
    @param placeholder (bool | None): True for placeholders only, False for the rest, None for both.
    @return (list[Entity]): the entities.
    """
    _require_optional_text("type filter", type)
    _require_optional_text("name filter", name)
    if placeholder is not None:
        _require_bool("placeholder filter", placeholder)
    equals: dict[str, Any] = {}
    if name is not None:
        equals["name"] = _clean_text(name)
    fetch = partial(runner.match_nodes, ns, L_ENTITY, equals=equals, id_gt=after)
    if type is None and placeholder is None:
        return [decode_entity(r) for r in await fetch(skip=skip, limit=limit)]

    key = partial(entity_type_key, canonical=canonical)
    types = None if type is None else [_clean_text(type)] if spellings is None else spellings(_clean_text(type))
    wanted = None if types is None else {key(t) for t in types}

    def keep(row: dict) -> bool:
        if wanted is not None and key(row["type"]) not in wanted:
            return False
        return placeholder is None or bool(row.get("placeholder")) == placeholder

    if types is not None:
        prefixes = _id_prefixes(types)
        if prefixes is not None:
            found = await _read_prefixes(runner, ns, equals, prefixes, after, skip + limit, keep)
            return [decode_entity(r) for r in found[skip : skip + limit]]
    found = []
    cursor = after
    while len(found) < skip + limit:
        rows = await runner.match_nodes(ns, L_ENTITY, equals=equals, id_gt=cursor, skip=0, limit=_BATCH)
        if not rows:
            break
        cursor = rows[-1]["id"]
        found.extend(filter(keep, rows))
        if len(rows) < _BATCH:
            break
    return [decode_entity(r) for r in found[skip : skip + limit]]


async def _delete_traces_quietly(runner: GraphPrimitives, ns: str, traces: Mapping[str, Collection[str]]) -> int:
    """Delete the steps of some decisions no lookup can find, then their trace nodes, then the steps the lookup found.

    A cut-off delete then leaves each decision as either a trace the lookup still reaches through the steps it found,
    or a trace with no steps that an actor or outcome lookup reaches.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param traces (Mapping[str, Collection[str]]): each trace id and the ids of its steps the lookup returned.
    @return (int): how many traces had a node or a found step removed.
    """
    stored = await _existing(runner, ns, L_TRACE, sorted(traces))
    steps = await _edges_into(runner, ns, L_TRACE, L_STEP, "from_in", sorted(stored), type=R_HAS_STEP)
    hidden = [edge["to_id"] for edge in steps if edge["to_id"] not in traces[edge["from_id"]]]
    found = sorted({sid for sids in traces.values() for sid in sids})
    for label, ids in ((L_STEP, hidden), (L_TRACE, sorted(stored)), (L_STEP, found)):
        for batch in _batches(ids):
            await runner.delete_nodes(ns, label, batch)
    return sum(tid in stored or bool(sids) for tid, sids in traces.items())


async def _delete_moved_trace(runner: GraphPrimitives, ns: str, tid: str, found: Collection[str] = ()) -> None:
    """Delete a decision written again at a new id, its node before its steps, so a cut never leaves it fewer steps.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param tid (str): the old trace id.
    @param found (Collection[str]): ids of its steps a lookup returned, deleted even when the node is already gone.
    @return (None): nothing.
    """
    steps = await runner.child_nodes(ns, L_TRACE, tid, R_HAS_STEP, L_STEP)
    await _delete_traces_quietly(runner, ns, {tid: {*found, *(s["id"] for s in steps)}})


async def _reads(runner: GraphPrimitives, *reads: Callable[[], Awaitable[Any]]) -> list[Any]:
    """Run independent reads in bounded groups, waiting for the whole group before raising a failure.

    @param runner (GraphPrimitives): graph runner, sequential unless it supports parallel_reads.
    @param reads (Callable[[], Awaitable[Any]]): deferred independent reads.
    @return (list[Any]): their results, in order.
    """
    width = max(1, getattr(runner, "parallel_reads", 1))
    out: list[Any] = []
    for start in range(0, len(reads), width):
        if width == 1:
            out.append(await reads[start]())
            continue
        results = await asyncio.gather(*(read() for read in reads[start : start + width]), return_exceptions=True)
        for result in results:
            if isinstance(result, BaseException):
                raise result
        out.extend(results)
    return out


async def _deferred(read: Callable[[], Awaitable[_T]]) -> tuple[_T, None] | tuple[None, Exception]:
    """Run a read, returning the exception it raises instead of raising it.

    @param read (Callable[[], Awaitable[_T]]): the read.
    @return (tuple[_T, None] | tuple[None, Exception]): its result and None, or None and the Exception it raised.
    """
    try:
        return await read(), None
    except Exception as exc:  # noqa: BLE001
        return None, exc


async def _settled(held: tuple[_T, None] | tuple[None, Exception]) -> _T:
    """Return what a _deferred read gave, raising the exception it held.

    @param held (tuple[_T, None] | tuple[None, Exception]): the read's result and exception, as _deferred gives them.
    @return (_T): the result.
    """
    if held[1] is not None:
        raise held[1]
    return held[0]


async def _read_alongside(
    runner: GraphPrimitives, read: Callable[[], Awaitable[Any]], later: Callable[[], Awaitable[Any]]
) -> tuple[Any, Callable[[], Awaitable[Any]]]:
    """Run a read, starting an independent read the caller needs later in the same group when the store overlaps reads.

    The later read's failure is held until the caller awaits it, so errors surface where they did when it ran alone.
    A store without parallel_reads runs the later read only when it is awaited, as before.

    @param runner (GraphPrimitives): graph runner.
    @param read (Callable[[], Awaitable[Any]]): the read needed now.
    @param later (Callable[[], Awaitable[Any]]): the independent read needed later.
    @return (tuple[Any, Callable[[], Awaitable[Any]]]): the read's result, and the later read to await.
    """
    if max(1, getattr(runner, "parallel_reads", 1)) == 1:
        return await read(), later
    first, held = await _reads(runner, read, partial(_deferred, later))
    return first, partial(_settled, held)


async def _delete_traces(runner: GraphPrimitives, ns: str, traces: Mapping[str, Collection[str]]) -> int:
    """Delete decision traces, each with the ids of its steps a lookup found, and their evidence.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param traces (Mapping[str, Collection[str]]): each trace id and its found step ids.
    @return (int): how many traces had a node or a found step removed.
    """
    deleted = await _delete_traces_quietly(runner, ns, traces)
    await _delete_nodes_where(runner, ns, L_EVIDENCE, "target_id", sorted(traces))
    return deleted


async def _traces_touching_relations(runner: GraphPrimitives, ns: str, rids: list[str]) -> dict[str, set[str]]:
    """Find decision traces that use any of some relations as one of their steps, with the steps that matched.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rids (list[str]): relation ids.
    @return (dict[str, set[str]]): each owning trace id and the ids of its matching steps.
    """
    found: dict[str, set[str]] = {}
    for step in await _nodes_where(runner, ns, L_STEP, "relation_id", rids):
        found.setdefault(_ids.trace_of_step(step["id"]), set()).add(step["id"])
    return found


async def _traces_touching_entities(runner: GraphPrimitives, ns: str, eids: list[str]) -> dict[str, set[str]]:
    """Find decision traces that reference any of some entities as actor, outcome, or step endpoint.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eids (list[str]): entity ids.
    @return (dict[str, set[str]]): each referencing trace id and the ids of its steps that matched, none when only the
        trace node does.
    """
    found: dict[str, set[str]] = {}
    for label, keys in ((L_TRACE, ("actor_entity", "outcome_entity")), (L_STEP, ("from_entity", "to_entity"))):
        for key in keys:
            for node in await _nodes_where(runner, ns, label, key, eids):
                if label == L_TRACE:
                    found.setdefault(node["id"], set())
                else:
                    found.setdefault(_ids.trace_of_step(node["id"]), set()).add(node["id"])
    for edge in await _edges_into(runner, ns, L_STEP, L_ENTITY, "to_in", eids):
        found.setdefault(_ids.trace_of_step(edge["from_id"]), set()).add(edge["from_id"])
    return found


async def _traces_naming_entities(runner: GraphPrimitives, ns: str, eids: list[str]) -> set[str]:
    """Find decision traces that name any of some entities as actor, outcome, or considered alternative.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eids (list[str]): entity ids.
    @return (set[str]): the trace ids.
    """
    found = {e["from_id"] for e in await _edges_into(runner, ns, L_TRACE, L_ENTITY, "to_in", eids, type=R_CONSIDERED)}
    for key in ("actor_entity", "outcome_entity"):
        found.update(node["id"] for node in await _nodes_where(runner, ns, L_TRACE, key, eids))
    return found


async def _repoint_steps(
    runner: GraphPrimitives, ns: str, tids: Iterable[str], moved: Mapping[str, str], *, preserve_timestamp: bool = False
) -> None:
    """Point the steps of decision traces at the new ids of relations that moved, in trace id order.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param tids (Iterable[str]): the trace ids to rewrite.
    @param moved (Mapping[str, str]): each moved relation id to its new id.
    @param preserve_timestamp (bool): rewrite only the steps without updating the decision itself.
    @return (None): nothing.
    """
    for tid in sorted(tids):
        if preserve_timestamp:
            await runner.lock_node(ns, L_TRACE, tid)
        trace = await get_trace(runner, ns, tid)
        if trace is not None:
            steps = [moved.get(s.relation_id, s.relation_id) for s in trace.steps]
            if preserve_timestamp:
                await _write_steps(runner, ns, tid, await _resolve_steps(runner, ns, steps))
            else:
                await update_trace(runner, ns, tid, steps=steps)


async def delete_entity(
    runner: GraphPrimitives, ns: str, eid: str, caps: Mapping[str, RelationCap] | None = None
) -> dict[str, Any]:
    """Delete an entity and everything attached to it, including the merge records it survived or was absorbed in.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eid (str): entity id.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @return (dict[str, Any]): counts of what was removed and restored, and a warning per certified relation removed.
    """
    eid = _ids.canonical_entity_id(eid)
    counts = await delete_entities(runner, ns, [eid], caps)
    if not counts["deleted_entities"]:
        raise await missing_entity(runner, ns, eid)
    return counts


async def _edges_into(
    runner: GraphPrimitives,
    ns: str,
    from_label: str,
    to_label: str | None,
    side: str,
    ids: list[str],
    **filters: object,
) -> list[dict]:
    """Read every version of the edges from one label anchored at a list of endpoints, a batch per query.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param from_label (str): source node label.
    @param to_label (str | None): destination node label, or None for any.
    @param side (str): "from_in" or "to_in", which endpoint the ids anchor.
    @param ids (list[str]): the endpoint ids.
    @param filters (object): further match_edges filters, such as type or current_only.
    @return (list[dict]): the edge rows.
    """
    rows: list[dict] = []
    for batch in _batches(ids):
        fetch = partial(runner.match_edges, ns, from_label=from_label, to_label=to_label, **filters, **{side: batch})
        rows += await _paged(fetch, page=_BATCH)
    return rows


async def _preferences_about(runner: GraphPrimitives, ns: str, eids: set[str]) -> list[dict]:
    """Read the current preferences whose about_entity is one of some entities.

    One entity is matched by property; several read the current preferences of every profile once and filter here.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eids (set[str]): entity ids.
    @return (list[dict]): the current preference edge rows.
    """
    fetch = partial(runner.match_edges, ns, from_label=L_PROFILE, current_only=True)
    if len(eids) == 1:
        return await _paged(partial(fetch, equals={"about_entity": next(iter(eids))}), page=_BATCH)
    profiles = [n["id"] for n in await _paged(partial(runner.match_nodes, ns, L_PROFILE), page=_BATCH)]
    current = await _edges_into(runner, ns, L_PROFILE, None, "from_in", profiles, current_only=True)
    current.sort(key=lambda e: e["props"]["id"])
    return [e for e in current if e["props"].get("about_entity") in eids]


def _authored_versions(edges: Iterable[dict]) -> int:
    """Count the preference versions a caller wrote, leaving out those only written to drop a deleted about_entity.

    @param edges (Iterable[dict]): preference edge rows.
    @return (int): how many rows were not written by an entity delete.
    """
    return sum(not e["props"].get(ABOUT_DROPPED) for e in edges)


async def _delete_nodes_where(runner: GraphPrimitives, ns: str, label: str, key: str, values: list[str]) -> None:
    """Detach-delete every node of one label whose property is one of some values, a batch per query.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param label (str): node label.
    @param key (str): the property.
    @param values (list[str]): the accepted values.
    @return (None): nothing.
    """
    doomed = [n["id"] for n in await _nodes_where(runner, ns, label, key, values)]
    for batch in _batches(doomed):
        await runner.delete_nodes(ns, label, batch)


def _when(value: object) -> datetime:
    """Read a stored time as an aware datetime.

    @param value (object): the stored ISO text.
    @return (datetime): the time, naive values read as UTC.
    """
    return aware(cast(datetime, from_iso(value)))


def _first_created(edges: Iterable[dict]) -> dict[str, datetime]:
    """Return the oldest created_at time stored for each relation id.

    @param edges (Iterable[dict]): edge rows with id and created_at props.
    @return (dict[str, datetime]): each relation id to its earliest created_at.
    """
    first: dict[str, datetime] = {}
    for edge in edges:
        props = edge["props"]
        rid, created = props["id"], _when(props["created_at"])
        if rid not in first or created < first[rid]:
            first[rid] = created
    return first


async def _pending_tombstones(
    runner: GraphPrimitives, ns: str, kind: str, written: Mapping[str, datetime]
) -> list[dict]:
    """Return every tombstone written at or after a still-stored target's first write time.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param kind (str): "entity" or "relation".
    @param written (Mapping[str, datetime]): when each still stored target was first written.
    @return (list[dict]): matching tombstone rows.
    """
    if not written:
        return []
    rows = await _nodes_where(runner, ns, L_TOMBSTONE, "target_id", sorted(written), equals={"kind": kind})
    return [row for row in rows if _when(row["deleted_at"]) >= aware(written[row["target_id"]])]


async def clear_pending_tombstones(
    runner: GraphPrimitives, ns: str, kind: str, written: Mapping[str, datetime]
) -> None:
    """Remove pending tombstones for targets moved or removed without burying them.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param kind (str): "entity" or "relation".
    @param written (Mapping[str, datetime]): when each still stored target was first written.
    @return (None): nothing.
    """
    rows = await _pending_tombstones(runner, ns, kind, written)
    for batch in _batches([row["id"] for row in rows]):
        await runner.delete_nodes(ns, L_TOMBSTONE, batch)


async def _interrupted(runner: GraphPrimitives, ns: str, kind: str, written: Mapping[str, datetime]) -> dict[str, dict]:
    """Find the targets a cut-off delete already buried, so a retry of that delete keeps their tombstones.

    A tombstone belongs to an interrupted delete when its target is still stored and was first written at or before the
    tombstone's deleted_at; a target written after it was created again since an earlier delete.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param kind (str): "entity" or "relation".
    @param written (Mapping[str, datetime]): when each still stored target was first written.
    @return (dict[str, dict]): the latest matching tombstone for each target.
    """
    found: dict[str, dict] = {}
    for row in await _pending_tombstones(runner, ns, kind, written):
        target = row["target_id"]
        if target not in found or _when(row["deleted_at"]) > _when(found[target]["deleted_at"]):
            found[target] = row
    return found


Until = tuple[dict[Hashable, float], Any]
_OPEN = "~"


def _stated_in_turn(
    rows: Iterable[dict], held: Callable[[str, str], Hashable]
) -> list[tuple[str, dict[Hashable, Any], dict[Hashable, str]]]:
    """The values each source stated of one target, by property key, a source's records taken as one.

    Records that a merge or a dedupe moved have no known order, so with one of those they stay apart. A value the target
    refused comes before the source's others when the target kept one of those, and before another source's value.

    @param rows (Iterable[dict]): the target's evidence rows.
    @param held (Callable[[str, str], Hashable]): the _json_key of the value the target held of a property at a time,
        or an empty tuple for none.
    @return (list[tuple[str, dict[Hashable, Any], dict[Hashable, str]]]): property keys with some values, as
        _values_by_key gives them, and when their source changed each, or _OPEN, those stated last at the end.
    """
    said: dict[tuple[str, Any], list[tuple[str, str, dict[Hashable, Any], dict[Hashable, tuple[str, str]], str]]] = {}
    apart = set()
    rows = sorted(rows, key=_evidence_order)
    own: dict[tuple[str, Any], set[Hashable]] = {}
    for row in rows:
        for key, stated in _values_by_key(evidence_values(row)).items():
            own.setdefault((key, row.get("source_id")), set()).update(stated)
    for row in rows:
        values = evidence_values(row)
        for key, stated in _values_by_key(values).items():
            first = row.get("created_at") or ""
            at = rank = values.get("again", {}).get(key, first)
            if not at:
                now = held(key, first)
                took = now == next(reversed(stated))
                at, rank = "" if now in own[key, row.get("source_id")] and not took else first, first if took else ""
            spans = {
                i: (first if s[0] is None else s[0], s[1]) if s else (_OPEN, _OPEN)
                for i, s in _ended(values, key).items()
            }
            spans[next(reversed(stated))] = at, _OPEN
            said.setdefault((key, row.get("source_id")), []).append((at, first, stated, spans, rank))
            if values.get("moved"):
                apart.add((key, row.get("source_id")))
    out: list[tuple[str, str, dict[Hashable, Any], dict[Hashable, str]]] = []
    for (key, source), records in said.items():
        if (key, source) in apart:
            out += [(rank, key, stated, {}) for _, _, stated, _, rank in records]
            continue
        turns: dict[Hashable, Any] = {}
        ends: dict[Hashable, str] = {}
        records.sort(key=lambda record: record[0])
        times = [(begun, index) for *_, spans, _ in records for index, (begun, _) in spans.items()]
        times += [(first, index) for at, first, stated, *_ in records if at and len(stated) == 1 for index in stated]
        for *_, stated, spans, _ in records:
            for index, value in stated.items():
                turns.pop(index, None)
                turns[index] = value
                begun, end = spans[index]
                end = min([end, *(t for t, other in times if t > begun and other != index)])
                ends[index] = max(ends.get(index, ""), end)
        out.append((records[-1][-1], key, turns, ends))
    return [one[1:] for one in sorted(out, key=lambda one: one[0])]


def _stated_until(
    rows: Iterable[dict],
    sets: Sequence[Mapping[str, Any]],
    starts: Sequence[str],
    by_hand: Collection[tuple[int, str]] = (),
) -> dict[str, Until]:
    """How long the values some evidence rows state of one target count as theirs, over the property sets it held.

    A value a source changed was stated before the target last held the source's newest one, so a later set with the
    changed value got it from someone else, as did a set that took it back after the source changed it. An erased source
    and one that stays count alike, so that erasing both leaves no value of theirs.

    @param rows (Iterable[dict]): the target's evidence rows.
    @param sets (Sequence[Mapping[str, Any]]): the property sets the target held, oldest first.
    @param starts (Sequence[str]): when the target took each set.
    @param by_hand (Collection[tuple[int, str]]): the values written by hand, which are not theirs (see _hand_sets).
    @return (dict[str, Until]): by property key, the last set each value counts in, under its _json_key, and the newest
        value of the record whose newest value the target held last.
    """
    rows = list(rows)
    keys = {key for row in rows for key in evidence_values(row).get("properties", {})}
    runs: dict[tuple[str, Hashable], list[list[int]]] = {}
    for at, properties in enumerate(sets):
        for key in keys & properties.keys():
            found = runs.setdefault((key, _json_key(properties[key])), [])
            if found and found[-1][1] == at - 1:
                found[-1][1] = at
            else:
                found.append([at, at])

    def held(key: str, when: str) -> Hashable:
        at = bisect_right(starts, when) - 1
        return _json_key(sets[at][key]) if at >= 0 and key in sets[at] else ()

    said = _stated_in_turn(rows, held)
    out: dict[str, Until] = {}
    backs: dict[str, int] = {}
    for key, stated, ends in said:
        newest, value = next(reversed(stated.items()))
        last = runs[key, newest][-1][1] if (key, newest) in runs else None
        until, back = out.get(key, ({}, None))
        for index in stated:
            end = math.inf if last is None or index == newest else last
            if index == newest and last is not None and (runs[key, newest][-1][0], key) in by_hand:
                end = max((end for start, end in runs[key, newest] if (start, key) not in by_hand), default=0)
            if index != newest and (left := ends.get(index, _OPEN)) != _OPEN:
                own = [end for start, end in runs.get((key, index), []) if starts[start] <= left]
                end = min(end, max(own, default=0))
            until[index] = max(until.get(index, 0), end)
        at = -1 if last is None else last
        if at >= backs.get(key, -1):
            backs[key], back = at, value
        out[key] = until, back
    return out


def _statements(evidence: Iterable[dict]) -> dict[str, list[dict]]:
    """Cut some evidence rows down to what tells which source stated which values, and when.

    @param evidence (Iterable[dict]): the stored evidence rows.
    @return (dict[str, list[dict]]): each target's rows, oldest first, leaving out rows with no values.
    """
    out: dict[str, list[dict]] = {}
    for row in sorted(evidence, key=_evidence_order):
        if evidence_values(row).keys() - {"starts", "dropped", "returned"}:
            kept = {key: row.get(key) for key in ("id", "target_id", "source_id", "created_at", "values_json")}
            out.setdefault(row["target_id"], []).append(kept)
    return out


async def bury(
    runner: GraphPrimitives,
    ns: str,
    cause: str,
    entities: Iterable[dict],
    relations: Iterable[dict],
    deleted_at: datetime | None = None,
    history: Iterable[dict] = (),
    keep_properties: bool = True,
    evidence: Iterable[dict] = (),
) -> None:
    """Write a tombstone for each entity and relation about to be deleted, a relation's carrying its versions.

    Call it before the first delete, since a relation's versions exist nowhere else once they are deleted. A target
    that an earlier, cut-off delete already buried keeps that tombstone, so retrying the delete adds no second one.
    A relation's tombstone also keeps the values each source stated, since its evidence is deleted too and
    erase_source must still tell which of them a source gave.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param cause (str): "delete", "prune", or "dedupe".
    @param entities (Iterable[dict]): the stored entity nodes.
    @param relations (Iterable[dict]): one edge row of each relation, its newest version.
    @param deleted_at (datetime | None): the delete time, shared with the restores it causes, or None for now.
    @param history (Iterable[dict]): every version of those relations, in any order and possibly repeated.
    @param keep_properties (bool): keep the versions' properties; False stores them empty.
    @param evidence (Iterable[dict]): the stored evidence rows of those relations.
    @return (None): nothing.
    """
    at = cast(str, to_iso(deleted_at or now()))
    entities, relations, history = list(entities), list(relations), list(history)
    versions: dict[str, dict[int, dict]] = {}
    for edge in history:
        props = {k: v for k, v in edge["props"].items() if k != "ns"}
        if not keep_properties:
            props["properties_json"] = _dumps({})
        versions.setdefault(props["id"], {})[_revision(edge)] = props
    stated = _statements(evidence) if keep_properties else {}
    rows = [{"kind": "entity", "target_id": e["id"], "type": e["type"]} for e in entities]
    for e in relations:
        row = {
            "kind": "relation",
            "target_id": e["props"]["id"],
            "type": e["type"],
            "from_entity": e["from_id"],
            "to_entity": e["to_id"],
        }
        if row["target_id"] in versions:
            row["versions_json"] = _dumps([v for _, v in sorted(versions[row["target_id"]].items())])
        if row["target_id"] in stated:
            row["stated_json"] = _dumps(stated[row["target_id"]])
        rows.append(row)
    kept_entities = await _interrupted(runner, ns, "entity", {e["id"]: _when(e["created_at"]) for e in entities})
    kept_relations = await _interrupted(runner, ns, "relation", _first_created([*relations, *history]))
    nodes = []
    for row in rows:
        target = row["target_id"]
        previous = (kept_entities if row["kind"] == "entity" else kept_relations).get(target)
        if previous:
            if row["kind"] == "relation" and target in versions:
                merged = {int(v["revision"]): v for v in _loads(previous.get("versions_json"), [])}
                merged.update(versions[target])
                updated = {**previous, "versions_json": _dumps([v for _, v in sorted(merged.items())])}
                said = [*_stored_json(previous, "stated_json", [], list), *stated.get(target, [])]
                if said:
                    updated["stated_json"] = _dumps(list({r["id"]: r for r in said}.values()))
                nodes.append((previous["id"], updated))
            continue
        tid = _ids.tombstone_id(row["kind"], target, at)
        nodes.append((tid, {**row, "id": tid, "ns": ns, "cause": cause, "deleted_at": at}))
    for batch in _batches(nodes):
        await runner.upsert_nodes(ns, L_TOMBSTONE, batch)


async def _drop_alternatives(runner: GraphPrimitives, ns: str, considered: Mapping[str, set[str]]) -> None:
    """Drop considered alternatives from kept traces, leaving their links to the entity delete.

    The considered links stay until the entities are deleted with them, so a delete cut off after this write and
    retried still finds the traces by those links and sees nothing left to drop.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param considered (Mapping[str, set[str]]): the alternative entity ids to drop from each trace.
    @return (None): nothing.
    """
    tids = sorted(considered)
    await _lock_nodes(runner, ns, L_TRACE, tids)
    stored = await _nodes_by_id(runner, ns, L_TRACE, tids)
    rows: list[tuple[str, dict]] = []
    for trace in (decode_trace(stored[tid], []) for tid in tids if tid in stored):
        remaining = [a for a in trace.alternative_entities if a not in considered[trace.id]]
        if remaining == trace.alternative_entities:
            continue
        props = encode_trace_props(
            ns=ns,
            id=trace.id,
            title=trace.title,
            actor_entity=trace.actor_entity,
            summary=trace.summary,
            rationale=trace.rationale,
            status=trace.status,
            outcome_entity=trace.outcome_entity,
            alternative_entities=remaining,
            event_time=trace.event_time,
            created_at=trace.created_at,
            updated_at=now(),
            status_history=trace.status_history,
        )
        rows.append((trace.id, props))
    for batch in _batches(rows):
        await runner.upsert_nodes(ns, L_TRACE, batch)


async def delete_entities(
    runner: GraphPrimitives,
    ns: str,
    eids: list[str],
    caps: Mapping[str, RelationCap] | None = None,
    cause: str = "delete",
) -> dict[str, Any]:
    """Delete many entities and everything attached to them, reading and deleting in batches.

    The result matches deleting them one by one: their relations with every version and the relations' evidence,
    decisions that reference an entity or use one of those relations as a step, their profiles and the preferences
    pointing at them, their evidence, and the merge records they survived or were absorbed in. A considered
    alternative is dropped from a decision that is kept, and a kept preference about a deleted entity loses its
    about_entity in a new version. Ids that are not stored are skipped.

    deleted_preference_versions counts the versions of each preference removed with its subject or value entity, once
    per preference however many of its entities are deleted. A version written only to drop a deleted about_entity
    is never counted, so the total is the same in any delete order, in one batch, and in a prune.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eids (list[str]): canonical entity ids.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @param cause (str): what the tombstones record as the cause, "delete" or "prune".
    @return (dict[str, Any]): counts of what was removed and restored, and a warning per certified relation removed.
    """
    counts: dict[str, Any] = dict(_NO_DELETES)
    stored = await _nodes_by_id(runner, ns, L_ENTITY, _dedup_list(eids))
    eids = list(stored)
    if not eids:
        return counts
    doomed = set(eids)
    outgoing, incoming, traces, considered_edges, found_profiles, about, valued, survived, absorbed = await _reads(
        runner,
        lambda: _edges_into(runner, ns, L_ENTITY, L_ENTITY, "from_in", eids),
        lambda: _edges_into(runner, ns, L_ENTITY, L_ENTITY, "to_in", eids),
        lambda: _traces_touching_entities(runner, ns, eids),
        lambda: _edges_into(runner, ns, L_TRACE, L_ENTITY, "to_in", eids, type=R_CONSIDERED),
        lambda: _nodes_by_id(runner, ns, L_PROFILE, [_ids.profile_id(eid) for eid in eids]),
        lambda: _preferences_about(runner, ns, doomed),
        lambda: _edges_into(runner, ns, L_PROFILE, L_ENTITY, "to_in", eids),
        lambda: _nodes_where(runner, ns, L_MERGE, "survivor_id", eids),
        lambda: _nodes_where(runner, ns, L_MERGE, "absorbed_id", eids),
    )
    versions = [e for e in (*outgoing, *incoming) if _is_relation_type(e["type"])]
    seen = {(edge["props"]["id"], _revision(edge)) for edge in versions}
    rids = _dedup_list(rid for rid, _ in seen)
    counts["deleted_relation_versions"] = len(seen)
    newest: dict[str, dict] = {}
    for edge in versions:
        _keep_newest(newest, edge)
    at = now()
    backing = await _nodes_where(runner, ns, L_EVIDENCE, "target_id", rids)
    await bury(runner, ns, cause, stored.values(), newest.values(), at, versions, evidence=backing)
    profiles = list(found_profiles)
    gone_profiles = set(profiles)
    merges = _dedup_list(n["id"] for n in (*survived, *absorbed))
    stepped, authored, evidence, entries = await _reads(
        runner,
        lambda: _traces_touching_relations(runner, ns, rids),
        lambda: _edges_into(runner, ns, L_PROFILE, None, "from_in", profiles),
        lambda: _nodes_where(runner, ns, L_EVIDENCE, "target_id", eids),
        lambda: _nodes_where(runner, ns, L_MERGE_ENTRY, "merge_id", merges),
    )
    for tid, steps in stepped.items():
        traces.setdefault(tid, set()).update(steps)
    counts["deleted_decisions"] = await _delete_traces(runner, ns, traces)
    considered: dict[str, set[str]] = {}
    for edge in considered_edges:
        if edge["from_id"] not in traces:
            considered.setdefault(edge["from_id"], set()).add(edge["to_id"])
    await _drop_alternatives(runner, ns, considered)

    counts["deleted_preference_versions"] = _authored_versions(authored)
    for pref in about:
        if pref["to_id"] not in doomed and pref["from_id"] not in gone_profiles:
            await update_preference(
                runner,
                ns,
                pref["props"]["id"],
                strength=None,
                properties=None,
                remove_properties=[],
                event_time=None,
                clear=["about_entity"],
                about_dropped=True,
            )
    counts["deleted_preference_versions"] += _authored_versions(
        e for e in valued if e["type"] in PREFERENCE_EDGE_TYPES and e["from_id"] not in gone_profiles
    )
    for batch in _batches(profiles):
        await runner.delete_nodes(ns, L_PROFILE, batch)
    for batch in _batches([n["id"] for n in (*backing, *evidence)]):
        await runner.delete_nodes(ns, L_EVIDENCE, batch)
    gone_prefs = [e["props"]["id"] for e in (*authored, *valued) if _is_preference_type(e["type"])]
    await _delete_nodes_where(runner, ns, L_EVIDENCE, "target_id", _dedup_list(gone_prefs))
    for batch in _batches(eids):
        await delete_entity_nodes(runner, ns, batch)
    for batch in _batches([n["id"] for n in entries]):
        await runner.delete_nodes(ns, L_MERGE_ENTRY, batch)
    for batch in _batches(merges):
        await runner.delete_nodes(ns, L_MERGE, batch)
    counts["deleted_entities"] = len(eids)
    counts["warnings"] = _certified_deleted(newest.values())
    counts["restored_relations"] = await resettle_endpoints(runner, ns, newest.values(), caps, at, deleting="")
    return counts


async def delete_relations(
    runner: GraphPrimitives,
    ns: str,
    rids: list[str],
    caps: Mapping[str, RelationCap] | None = None,
    cause: str = "delete",
    keep_properties: bool = True,
    erasing: str = "",
) -> dict[str, Any]:
    """Delete many relations with every version, skipping ids that are not stored, reading and deleting in batches.

    The result matches deleting them one by one, except that the max_count endpoints are settled once after every
    delete, so a relation that an earlier delete would restore and a later one deletes is never restored and so is
    counted neither as restored nor as a deleted version of that intermediate revision.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rids (list[str]): relation ids.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @param cause (str): what the tombstones record as the cause, "delete" or "prune".
    @param keep_properties (bool): keep the properties in the tombstones' versions; False stores them empty.
    @param erasing (str): the source being erased, or empty for a plain deletion.
    @return (dict[str, Any]): counts of what was removed and restored, and a warning per certified relation removed.
    """
    counts: dict[str, Any] = dict(_NO_DELETES)
    versions = await _relation_versions(runner, ns, _dedup_list(rids))
    if not versions:
        return counts
    found = list(versions)
    newest = [max(versions[rid], key=_revision) for rid in found]
    at = now()
    history = [e for edges in versions.values() for e in edges]
    evidence = await _nodes_where(runner, ns, L_EVIDENCE, "target_id", found)
    await bury(runner, ns, cause, [], newest, at, history, keep_properties, evidence)
    counts["deleted_decisions"] = await _delete_traces(runner, ns, await _traces_touching_relations(runner, ns, found))
    delete_from = getattr(runner, "delete_edges_from", None)
    for batch in _batches(found, _RELATION_ID_BATCH):
        if delete_from is None:
            for rid in batch:
                await runner.delete_edges(ns, rid)
        else:
            await delete_from(ns, batch, [e["from_id"] for rid in batch for e in versions[rid]])
    counts["deleted_relation_versions"] = sum(map(len, versions.values()))
    for batch in _batches([row["id"] for row in evidence]):
        await runner.delete_nodes(ns, L_EVIDENCE, batch)
    counts["warnings"] = _certified_deleted(newest)
    counts["restored_relations"] = await resettle_endpoints(runner, ns, newest, caps, at, deleting=erasing)
    return counts


async def _relation_versions(
    runner: GraphPrimitives, ns: str, rids: list[str], kind: str = "relation"
) -> dict[str, list[dict]]:
    """Read every version of many relations or preferences, a batch of ids per query where the store can.

    A server may cap a long answer, so a batch with a page of rows or more is read again in halves.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rids (list[str]): relation or preference ids.
    @param kind (str): "relation" or "preference", what the ids name.
    @return (dict[str, list[dict]]): the versions of each stored one by id, in the order the ids were given; ids that
        name none are left out.
    """
    label, keep = (L_ENTITY, _is_relation_type) if kind == "relation" else (L_PROFILE, _is_preference_type)
    by_id = getattr(runner, "edge_versions", None)
    found: dict[str, list[dict]] = {}
    pending = [*_batches(rids, _RELATION_ID_BATCH)][::-1]
    while pending:
        batch = pending.pop()
        rows = None if by_id is None else await by_id(ns, label, L_ENTITY, batch)
        if rows is None:
            rows = [edge for rid in batch for edge in await runner.list_edge_versions(ns, rid)]
        elif len(rows) >= _PAGE and len(batch) > 1:
            pending += [batch[len(batch) // 2 :], batch[: len(batch) // 2]]
            continue
        for edge in rows:
            if keep(edge["type"]):
                found.setdefault(edge["props"]["id"], []).append(edge)
    return {rid: found[rid] for rid in rids if rid in found}


def _is_relation_type(rtype: str) -> bool:
    """Report whether an edge type is a user relation rather than a reserved internal edge.

    @param rtype (str): the edge type.
    @return (bool): True when the edge is a user relation.
    """
    return rtype not in EDGE_TYPES


def _is_preference_type(rtype: str) -> bool:
    """Report whether an edge type is a preference edge.

    @param rtype (str): the edge type.
    @return (bool): True when the edge is a preference.
    """
    return rtype in PREFERENCE_EDGE_TYPES


def _relation_of(edge: dict) -> Relation:
    return decode_relation(edge["props"], from_entity=edge["from_id"], to_entity=edge["to_id"], type=edge["type"])


def _preference_of(edge: dict) -> Preference:
    stance = preference_stance_of(edge["type"]) or "preference"
    return decode_preference(edge["props"], value_entity=edge["to_id"], profile_id=edge["from_id"], stance=stance)


async def _typed_edge_versions(runner: GraphPrimitives, ns: str, eid: str, keep: Callable[[str], bool]) -> list[dict]:
    """Return the stored versions of an edge whose type is kept, so a lookup never crosses edge types.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eid (str): edge id.
    @param keep (Callable[[str], bool]): predicate selecting the edge type for this object kind.
    @return (list[dict]): the matching edge versions, empty when the id names a different edge type.
    """
    return [e for e in await runner.list_edge_versions(ns, eid) if keep(e["type"])]


async def get_relation_current(runner: GraphPrimitives, ns: str, rid: str, at: AsOf | None = None) -> Relation | None:
    """Fetch the current version of a relation by id.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rid (str): relation id.
    @param at (AsOf | None): fetch the version valid at this time (see read_at) instead of the current one, with
        source_count recounted for at.known.
    @return (Relation | None): the current version, or None.
    """
    _ids._require_str("relation id", rid, "id")
    if at is not None and (at.scheduled is None or rid in at.scheduled):
        picked = version_as_of(map(_relation_of, await _typed_edge_versions(runner, ns, rid, _is_relation_type)), at)
        return None if picked is None else (await with_known_sources(runner, ns, [picked], at.known))[0]
    edge = await runner.get_current_edge(ns, rid)
    if edge is None or not _is_relation_type(edge["type"]):
        return None
    return _relation_of(edge)


async def relation_exists(runner: GraphPrimitives, ns: str, rid: str) -> bool:
    """Report whether any version of a relation (not another edge type) exists.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rid (str): relation id.
    @return (bool): True when a relation with this id exists.
    """
    return bool(await _typed_edge_versions(runner, ns, rid, _is_relation_type))


async def list_relation_versions(runner: GraphPrimitives, ns: str, rid: str, *, newest_first: bool) -> list[Relation]:
    """Return every version of a relation.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rid (str): relation id.
    @param newest_first (bool): order newest first when True.
    @return (list[Relation]): the versions.
    """
    _ids._require_str("relation id", rid, "id")
    rels = [_relation_of(e) for e in await _typed_edge_versions(runner, ns, rid, _is_relation_type)]
    return rels[::-1] if newest_first else rels


class _Claim(NamedTuple):
    state: list[int]
    contended: Callable[[], bool]


_CLAIMS: dict[tuple[Any, str, str], list[int]] = {}
_HELD: ContextVar[dict[tuple[Any, str, str], _Claim] | None] = ContextVar("selfgraph_claims", default=None)
_GEN_TRACK: ContextVar[list[Any] | None] = ContextVar("selfgraph_gen_track", default=None)


@asynccontextmanager
async def claim_scope() -> AsyncIterator[None]:
    """Hold the relations and preferences a write attempt claims until it ends, sharing an enclosing attempt's scope.

    @return (AsyncIterator[None]): nothing; the claims taken inside are released on exit.
    """
    if _HELD.get() is not None:
        yield
        return
    held: dict[tuple[Any, str, str], _Claim] = {}
    token = _HELD.set(held)
    try:
        yield
    finally:
        _HELD.reset(token)
        for key, claim in held.items():
            claim.state[0] -= 1
            if not claim.state[0]:
                del _CLAIMS[key]


def _take_claim(runner: GraphPrimitives, ns: str, oid: str) -> _Claim:
    """Claim a relation or preference for the running write attempt, before it is read.

    On an auto-commit store the retire and the create are two statements, and writers that share an outer
    transaction share its lock, so of the writes that find a record with no current version only the one that held
    it first completes it, and only when no write found it current meanwhile.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param oid (str): the relation or preference id.
    @return (_Claim): the record's [holding attempts, times one found it current], and whether another may write it.
    """
    held = _HELD.get()
    key = (runner, ns, oid)
    if key not in held:
        state = _CLAIMS.setdefault(key, [0, 0])
        state[0] += 1
        first, seen = state[0] == 1, state[1]
        held[key] = _Claim(state, lambda: not first or state[1] != seen)
    return held[key]


def _found_current(claim: _Claim) -> None:
    """Record that a write attempt found a record current, so it may retire that version before writing the next.

    @param claim (_Claim): the attempt's claim on the record, from _take_claim.
    @return (None): nothing.
    """
    claim.state[1] += 1


def _require_unshared(claim: _Claim, oid: str, kind: str) -> None:
    """Raise TransientError when another write may be writing a relation or preference found with no current version.

    @param claim (_Claim): the record's claim, from _take_claim.
    @param oid (str): the relation or preference id.
    @param kind (str): "relation" or "preference", for the error.
    @return (None): nothing; raises TransientError for a record another write may still be writing.
    """
    if claim.contended():
        raise TransientError(f"{kind} {oid!r} has no current version right now (concurrent write); retry")


async def _write_relation_version(
    runner: GraphPrimitives, ns: str, from_id: str, rtype: str, to_id: str, props: dict
) -> Relation:
    """Write a relation version as the current one.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param from_id (str): source entity id.
    @param rtype (str): relation type.
    @param to_id (str): destination entity id.
    @param props (dict): the encoded version.
    @return (Relation): the written version.
    """
    _reject_reserved_rel_type(rtype, rtype)
    await schedule(runner, ns, [props])
    if not await runner.create_edge(ns, rtype, L_ENTITY, from_id, L_ENTITY, to_id, props):
        await _raise_missing_endpoints(runner, ns, from_id, to_id)
    return decode_relation(props, from_entity=from_id, to_entity=to_id, type=rtype)


async def _raise_missing_endpoints(runner: GraphPrimitives, ns: str, from_id: str, to_id: str) -> None:
    """Raise the error for a relation version whose endpoints are gone.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param from_id (str): source entity id.
    @param to_id (str): destination entity id.
    @return (None): nothing; always raises, naming a close id when one endpoint is missing.
    """
    await _require_endpoints(runner, ns, from_id, to_id, _ENDPOINT_HINT)
    raise ValidationError(
        f"relation endpoints not found (from={from_id!r}, to={to_id!r}); {_ENDPOINT_HINT}", code="unknown_reference"
    )


def _revision(edge: dict) -> int:
    return int(edge["props"]["revision"])


def _keep_newest(found: dict[str, dict], edge: dict) -> None:
    """Keep an edge version by id when it has a higher revision than the one kept so far.

    @param found (dict[str, dict]): the newest edge row by id, updated in place.
    @param edge (dict): the edge version.
    @return (None): nothing.
    """
    kept = found.get(edge["props"]["id"])
    if kept is None or _revision(edge) > _revision(kept):
        found[edge["props"]["id"]] = edge


async def _newest_edge(runner: GraphPrimitives, ns: str, eid: str, keep: Callable[[str], bool]) -> dict | None:
    """Return the highest revision of an edge whose type is kept, current or not.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eid (str): edge id.
    @param keep (Callable[[str], bool]): predicate selecting the edge type for this object kind.
    @return (dict | None): the newest edge version, or None when no such edge exists.
    """
    return max(await _typed_edge_versions(runner, ns, eid, keep), key=_revision, default=None)


async def _newest_relation(runner: GraphPrimitives, ns: str, rid: str) -> Relation:
    """Return the highest revision of a relation, current or not.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rid (str): relation id.
    @return (Relation): the newest version.
    """
    return _relation_of(await _newest_edge(runner, ns, rid, _is_relation_type))


def invalidated_note(rel: Relation | Preference) -> str:
    """Describe what retired a relation or preference and when, for errors about one that is not current.

    @param rel (Relation | Preference): the retired version.
    @return (str): the description.
    """
    kind = "preference" if isinstance(rel, Preference) else "relation"
    if rel.invalidated_by is None:
        return f"{kind} {rel.id} ended at {json_iso(rel.invalidated_at)}"
    return f"{kind} {rel.id} was invalidated by {rel.invalidated_by} at {json_iso(rel.invalidated_at)}"


def _require_same_ends(rid: str, stored: tuple[str, str, str], given: tuple[str, str, str]) -> None:
    """Reject a write that would change the endpoints or type of an existing relation.

    @param rid (str): the relation id.
    @param stored (tuple[str, str, str]): the stored (from, type, to).
    @param given (tuple[str, str, str]): the written (from, type, to).
    @return (None): nothing; raises ValidationError when they differ.
    """
    if stored != given:
        raise ValidationError(
            f"relation {rid!r} already exists with different endpoints/type; "
            "endpoints and type are immutable; create a new relation to change them",
            code="immutable_identity",
        )


async def _lock_current(
    runner: GraphPrimitives,
    ns: str,
    oid: str,
    kind: str,
    get: Callable[[GraphPrimitives, str, str], Awaitable[_Version | None]],
    keep: Callable[[str], bool],
    lock_on: Callable,
) -> _Version:
    """Return the current version of a relation or preference, read again under its lock so no writer slips in.

    An object whose newest version carries invalidated_at was retired by a contradiction, which is a settled state
    and raises ValidationError. One another write may still be writing raises TransientError (see _take_claim). Any
    other object with versions but no current one lost its create to an interrupted write, so its newest version is
    returned for the caller to complete.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param oid (str): the relation or preference id.
    @param kind (str): "relation" or "preference", for the errors.
    @param get (Callable[[GraphPrimitives, str, str], Awaitable[_Version | None]]): reads the current version, or None.
    @param keep (Callable[[str], bool]): predicate selecting the edge type for this object kind.
    @param lock_on (Callable): maps the current version to the (label, id) node to lock.
    @return (_Version): the current version under the lock, or the newest version when an interrupted update left none.
    """
    claim = _take_claim(runner, ns, oid)
    before = await get(runner, ns, oid) or cast(_Version, await _newest_unretired(runner, ns, oid, kind, keep))
    await runner.lock_node(ns, *lock_on(before))
    if getattr(runner, "lock_refreshes_reads", True) is False:
        if before.is_current:
            _found_current(claim)
        else:
            _require_unshared(claim, oid, kind)
        return before
    current = await get(runner, ns, oid)
    if current is not None:
        _found_current(claim)
        return current
    if before.is_current:
        raise TransientError(f"{kind} {oid!r} was changed concurrently; retry")
    _require_unshared(claim, oid, kind)
    return cast(_Version, await _newest_unretired(runner, ns, oid, kind, keep))


async def _newest_unretired(
    runner: GraphPrimitives, ns: str, oid: str, kind: str, keep: Callable[[str], bool]
) -> Relation | Preference:
    """Return the newest version of a relation or preference with no current one, unless a contradiction retired it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param oid (str): the relation or preference id.
    @param kind (str): "relation" or "preference", for the errors.
    @param keep (Callable[[str], bool]): predicate selecting the edge type for this object kind.
    @return (Relation | Preference): the newest version.
    """
    latest = _unretired(await _newest_edge(runner, ns, oid, keep), ns, oid, kind)
    return (_relation_of if kind == "relation" else _preference_of)(latest)


def _unretired(latest: dict | None, ns: str, oid: str, kind: str) -> dict:
    """Return the newest version of a record with no current one, unless there is none or a contradiction retired it.

    A version whose retirement is still ahead of now is current until then, so it is returned.

    @param latest (dict | None): the newest edge version, or None when the record has none.
    @param ns (str): namespace.
    @param oid (str): the relation or preference id.
    @param kind (str): "relation" or "preference", for the errors.
    @return (dict): the newest version; raises NotFoundError without one and ValidationError for a retired one.
    """
    if latest is None:
        raise NotFoundError(kind.capitalize(), oid, namespace=ns)
    version = (_relation_of if kind == "relation" else _preference_of)(latest)
    if version.invalidated_at is not None and version.invalidated_at <= now():
        raise ValidationError(
            f"{invalidated_note(version)}; create it again to reassert it", code=f"{kind}_invalidated"
        )
    return latest


async def _precheck_nodes(runner: GraphPrimitives, ns: str, label: str, rows: list[tuple[str, dict]]) -> None:
    """Ask the store whether node upserts fit its limits before any prior state is mutated.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param label (str): the node label.
    @param rows (list[tuple[str, dict]]): (id, encoded properties) pairs, as upsert_nodes takes them.
    @return (None): nothing; raises when the store would reject a write.
    """
    check = getattr(runner, "check_node_writes", None)
    if check is not None:
        check(ns, label, rows)


async def _precheck_edges(
    runner: GraphPrimitives, ns: str, from_label: str, to_label: str, rows: list[tuple[str, str, str, dict]]
) -> None:
    """Ask the store whether edge writes fit its limits before any prior state is mutated.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param from_label (str): the source node label.
    @param to_label (str): the destination node label.
    @param rows (list[tuple[str, str, str, dict]]): (type, from id, to id, encoded properties), as create_edges
        takes them.
    @return (None): nothing; raises when the store would reject a write.
    """
    check = getattr(runner, "check_edge_writes", None)
    if check is not None:
        check(ns, from_label, to_label, rows)


async def _current_relations(
    runner: GraphPrimitives, ns: str, keyed: list[tuple[str, RelationInput]], *, all_ids: bool = False
) -> dict[str, dict]:
    """Fetch the current version of many relations, or the newest version of one that has no current version.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param keyed (list[tuple[str, RelationInput]]): (relation id, input) pairs.
    @param all_ids (bool): look up every id across all endpoints, since an explicit id can match a generated id.
    @return (dict[str, dict]): each found relation's current edge row, else its newest edge row, by id.
    """
    wanted = {rid for rid, _ in keyed}
    found: dict[str, dict] = {}
    by_id = getattr(runner, "edge_versions", None)
    ids = _dedup_list(rid for rid, _ in keyed)
    versions = None
    if by_id is not None:
        versions = []
        for batch in _batches(ids, _RELATION_ID_BATCH):
            rows = await by_id(ns, L_ENTITY, L_ENTITY, batch)
            if rows is None:
                versions = None
                break
            versions.extend(rows)
    for current_only in (True, False):
        pending = _dedup_list(rel.from_entity for rid, rel in keyed if rid not in found)
        if versions is None:
            edges = await _edges_into(runner, ns, L_ENTITY, L_ENTITY, "from_in", pending, current_only=current_only)
        else:
            edges = [e for e in versions if e["props"]["is_current"] or not current_only]
        for edge in edges:
            if edge["props"]["id"] in wanted and _is_relation_type(edge["type"]):
                _keep_newest(found, edge)
        wanted -= set(found)
    if versions is not None:
        return found
    for rid in _dedup_list(rid for rid, rel in keyed if all_ids or rel.id is not None):
        if rid not in found:
            edge = await _newest_edge(runner, ns, rid, _is_relation_type)
            if edge is not None:
                found[rid] = edge
    return found


async def require_relation_identities(runner: GraphPrimitives, ns: str, relations: list[RelationInput]) -> None:
    """Reject conflicting relation ids before the insert writes any facts or provenance.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): namespace.
    @param relations (list[RelationInput]): the final canonical relations to write.
    @return (None): nothing; raises ValidationError if a relation id names different endpoints or types.
    """
    if not relations:
        return
    keyed = []
    for relation in relations:
        rtype = _ids.normalize_rel_type(relation.type)
        rid = relation.id or _ids.relation_id(relation.from_entity, rtype, relation.to_entity)
        keyed.append((rid, relation, (relation.from_entity, rtype, relation.to_entity)))
    stored = await _current_relations(runner, ns, [(rid, relation) for rid, relation, _ in keyed], all_ids=True)
    identities = {rid: (edge["from_id"], edge["type"], edge["to_id"]) for rid, edge in stored.items()}
    for rid, _, identity in keyed:
        _require_same_ends(rid, identities.setdefault(rid, identity), identity)


class RelationCap(NamedTuple):
    canonical: str
    types: tuple[str, ...]
    limits: tuple[tuple[str, int], ...]


def effective_time(version: Relation | Preference | DecisionTrace) -> datetime:
    """The time a relation, preference, or decision took effect: its event time, else its creation time.

    @param version (Relation | Preference | DecisionTrace): the version.
    @return (datetime): the effective time.
    """
    return aware(version.event_time or version.created_at)


def _reasserts(prev: Relation, effective: datetime, retired_with_source: Collection[str] = ()) -> bool:
    """Tell whether a write at an effective time brings a retired relation back as current.

    @param prev (Relation): the stored version.
    @param effective (datetime): the write's effective time.
    @param retired_with_source (Collection[str]): relation ids retired along with a self-retired source version.
    @return (bool): True when prev is retired and the write reasserts it.
    """
    return not prev.is_current and (
        prev.invalidated_at is None or effective >= prev.invalidated_at or prev.id in retired_with_source
    )


def _inherited_start(prev: Relation, contradiction: str, returns: bool, created_at: datetime) -> datetime | None:
    """The event time an undated write of a stored relation keeps from it.

    @param prev (Relation): the stored version.
    @param contradiction (str): the contradiction mode.
    @param returns (bool): the source states it again after dropping it, so a start before its retirement is not kept.
    @param created_at (datetime): the write's timestamp.
    @return (datetime | None): the event time, or None to start at the write.
    """
    if prev.invalidated_at is not None and contradiction != "supersede":
        return None
    return None if returns and not _reasserts(prev, aware(prev.event_time or created_at)) else prev.event_time


async def retired_since(
    runner: GraphPrimitives, ns: str, moved: Iterable[dict], caps: Mapping[str, RelationCap] | None, since: datetime
) -> list[dict]:
    """The newest versions of the relations at some relations' max_count endpoints that the limit retired since a time.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param moved (Iterable[dict]): the edge rows whose endpoints to read, each with its type and endpoints.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @param since (datetime): the earliest time the retirement was written.
    @return (list[dict]): the retired edge rows.
    """
    caps = caps or {}
    ends = [(e["type"], e["from_id"], e["to_id"]) for e in moved]
    found = [
        e
        for e in (await _endpoint_edges(runner, ns, caps, ends)).values()
        if e["props"].get("invalidated_by") and (from_iso(e["props"].get("invalidated_known_at")) or _NEVER) >= since
    ]
    rivals = await _relation_versions(runner, ns, _dedup_list(e["props"]["invalidated_by"] for e in found))
    return [
        e for e in found if (by := rivals.get(e["props"]["invalidated_by"])) and by[0]["type"] in caps[e["type"]].types
    ]


def _by_source(by: str | None) -> bool:
    """Tell whether a retirement was by a source version that stopped stating the relation, not by a rival.

    @param by (str | None): the retired version's invalidated_by.
    @return (bool): True when a source version retired it.
    """
    return (by or "").startswith("sv:")


async def _retired_with_source(runner: GraphPrimitives, ns: str, stored: Mapping[str, dict]) -> set[str]:
    """List the stored relations that ended at the time their invalidator source version retired itself.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param stored (Mapping[str, dict]): the stored edge rows keyed by relation id.
    @return (set[str]): the relation ids retired along with a self-retired source version.
    """
    retired = [
        (rid, edge["props"])
        for rid, edge in stored.items()
        if not edge["props"]["is_current"] and _by_source(edge["props"].get("invalidated_by"))
    ]
    ids = _dedup_list(props["invalidated_by"] for _, props in retired)
    if not ids:
        return set()
    rows = await _nodes_by_id(runner, ns, L_SOURCE_VERSION, ids)
    marks: dict[str, tuple[datetime | None, datetime | None]] = {}
    for vid, row in rows.items():
        if row.get("replaced_by") != vid:
            continue
        history = _stored_json(row, "replacements_json", [], list)
        known = from_iso(history[-1].get("known_at")) if history and history[-1].get("by") == vid else None
        marks[vid] = (from_iso(row.get("replaced_at")), known)
    return {
        rid
        for rid, props in retired
        if (mark := marks.get(props["invalidated_by"])) is not None
        and mark[0] is not None
        and from_iso(props.get("invalidated_at")) == mark[0]
        and (mark[1] is None or from_iso(props.get("invalidated_known_at")) == mark[1])
    }


def _run_start(versions: Iterable[Relation | Preference]) -> datetime:
    """When a version's latest unbroken stretch of validity began; a reassertion after a retirement starts a new one.

    @param versions (Iterable[Relation | Preference]): versions of one relation or preference.
    @return (datetime): the start of the newest version's stretch.
    """
    ordered = sorted(versions, key=lambda v: v.revision, reverse=True)
    start = effective_time(ordered[0])
    for older, newer in zip(ordered[1:], ordered, strict=False):
        if older.invalidated_at is not None and effective_time(newer) >= aware(older.invalidated_at):
            break
        start = min(start, effective_time(older))
    return start


def _scheduled_explicit_end(versions: Iterable[Relation]) -> Relation | None:
    """Find the explicit scheduled end of the latest retired stretch, before any contradiction adjustments.

    @param versions (Iterable[Relation]): all revisions of the relation.
    @return (Relation | None): the explicitly ended revision, if still part of this stretch.
    """
    ordered = sorted(versions, key=lambda v: v.revision, reverse=True)
    explicit = None
    for index, version in enumerate(ordered):
        end, known = version.invalidated_at, version.invalidated_known_at
        if end is None:
            break
        if (
            index
            and effective_time(ordered[index - 1]) >= end
            and effective_time(ordered[index - 1]) != effective_time(version)
        ):
            break
        if version.invalidated_by is None and known is not None and end > known:
            if explicit is not None and explicit.invalidated_at != end:
                break
            explicit = version
    return explicit


def _cap_slots(
    caps: Mapping[str, RelationCap], rtype: str, from_entity: str, to_entity: str
) -> list[tuple[tuple[str, str, str], int]]:
    """List the constrained endpoint groups a relation belongs to, with each group's max_count.

    @param caps (Mapping[str, RelationCap]): the max_count limits by normalized relation type and alias.
    @param rtype (str): the normalized relation type.
    @param from_entity (str): the source entity id.
    @param to_entity (str): the destination entity id.
    @return (list[tuple[tuple[str, str, str], int]]): ((canonical type, side, endpoint), max_count) pairs.
    """
    cap = caps.get(rtype)
    if cap is None:
        return []
    return [((cap.canonical, side, from_entity if side == "from" else to_entity), limit) for side, limit in cap.limits]


def _relation_lock_ids(caps: Mapping[str, RelationCap] | None, ends: Iterable[tuple[str, str, str]]) -> list[str]:
    """The entity ids to lock before a relation write: every source, and every endpoint a max_count constrains.

    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @param ends (Iterable[tuple[str, str, str]]): each relation's (normalized type, source id, destination id).
    @return (list[str]): the entity ids to lock, in id order.
    """
    targets: set[str] = set()
    for rtype, from_entity, to_entity in ends:
        targets.add(from_entity)
        if caps is not None:
            for (_, _, endpoint), _ in _cap_slots(caps, rtype, from_entity, to_entity):
                targets.add(endpoint)
    return sorted(targets)


def _micros(at: datetime) -> int:
    """Whole microseconds since the Unix epoch, so a time ranks against the write orders in a tracker.

    @param at (datetime): the time.
    @return (int): microseconds since 1970-01-01T00:00:00Z.
    """
    return (aware(at) - _EPOCH) // timedelta(microseconds=1)


class Contradictions:
    def __init__(
        self,
        caps: Mapping[str, RelationCap],
        mode: str,
        current: Iterable[Relation],
        history: Iterable[Relation] = (),
        versions: Mapping[str, Iterable[Relation]] | None = None,
    ) -> None:
        """Track the current relations at every endpoint a schema max_count constrains.

        @param caps (Mapping[str, RelationCap]): the max_count limits by normalized relation type and alias.
        @param mode (str): "warn" keeps both relations of a conflict, "supersede" retires the older ones, "strict"
            raises ValidationError.
        @param current (Iterable[Relation]): the stored current relations at the constrained endpoints.
        @param history (Iterable[Relation]): the newest versions retired by contradictions or explicit ends there.
        @param versions (Mapping[str, Iterable[Relation]] | None): every stored version of those relations by id.
        """
        self._caps = caps
        self._mode = mode
        self._versions = {rid: list(found) for rid, found in (versions or {}).items()}
        self._starts: dict[str, datetime] = {}
        self._groups: dict[tuple[str, str, str], dict[str, tuple]] = {}
        self._past: dict[tuple[str, str, str], dict[str, tuple]] = {}
        self._ended: dict[str, tuple[str, datetime]] = {}
        self._where: dict[str, dict[tuple[str, str, str], None]] = {}
        self._order: dict[str, int] = {}
        self._dirty: dict[tuple[str, str, str], int] = {}
        self._certified = {rel.id for rel in current if rel.certified_at is not None}
        for rel in history:
            if rel.certified_at is not None:
                self._certified.add(rel.id)
            if rel.invalidated_by is not None and rel.invalidated_at is not None:
                self._ended[rel.id] = (rel.invalidated_by, rel.invalidated_at)
            for key, _ in _cap_slots(self._caps, rel.type, rel.from_entity, rel.to_entity):
                self._past.setdefault(key, {})[rel.id] = (*self.rank(rel), _micros(rel.created_at))
        for rel in current:
            for key, _ in _cap_slots(self._caps, rel.type, rel.from_entity, rel.to_entity):
                self._seat(key, rel.id, (*self.rank(rel), 0))

    def rank(self, version: Relation, *, restored: bool = False) -> tuple[datetime, datetime]:
        """Order a relation by effective time, then write time when current or restoring, and record its start.

        A restored version ranks by its earliest stored write time, so a pointer revision added when its retirer is
        deleted does not move it ahead of a relation written later. The rank uses the newest statement's
        effective time even if it has a scheduled end; the stretch start is only for validity windows.

        @param version (Relation): the relation version.
        @param restored (bool): whether a retired version is being restored as current.
        @return (tuple[datetime, datetime]): the sort key, newer last.
        """
        found = [v for v in self._versions.get(version.id, ()) if v.revision < version.revision] + [version]
        self._versions[version.id] = found
        explicit = _scheduled_explicit_end(found)
        stretch = found if explicit is None else [v for v in found if v.revision <= explicit.revision]
        self._starts[version.id] = _run_start(stretch)
        written = version.is_current or restored
        when = min(aware(v.created_at) for v in found) if restored else aware(version.created_at)
        if version.is_current:
            self._ended.pop(version.id, None)
        return (effective_time(version), when if written else _NEVER)

    def _fact_windows(
        self,
        rid: str,
        retired: Mapping[str, tuple[str, datetime]] | None = None,
    ) -> list[tuple[datetime, datetime | None]]:
        """Validity intervals of a relation by its recorded revisions and retirements.

        @param rid (str): the relation id.
        @param retired (Mapping[str, tuple[str, datetime]] | None): pending retirements from the current settle run.
        @return (list[tuple[datetime, datetime | None]]): list of (start, end) intervals where the relation was valid.
        """
        versions = self._versions.get(rid)
        if not versions:
            start = self._starts.get(rid)
            if start is None:
                return []
            item = (retired.get(rid) if retired else None) or self._ended.get(rid)
            return [(start, aware(item[1]) if item is not None else None)]
        item = (retired.get(rid) if retired else None) or self._ended.get(rid)
        check_versions = versions
        if item is not None:
            last = versions[-1]
            if last.invalidated_at != item[1] or last.invalidated_by != item[0]:
                check_versions = versions[:-1] + [
                    last.model_copy(update={"invalidated_at": item[1], "invalidated_by": item[0]})
                ]
        points: set[datetime] = set()
        for v in check_versions:
            points.add(effective_time(v))
            if v.invalidated_at is not None:
                points.add(aware(v.invalidated_at))
        sorted_points = sorted(points)
        windows: list[tuple[datetime, datetime | None]] = []
        for i, t in enumerate(sorted_points):
            if version_as_of(check_versions, AsOf(valid=t, known=None)) is not None:
                end = sorted_points[i + 1] if i + 1 < len(sorted_points) else None
                if windows and windows[-1][1] == t:
                    windows[-1] = (windows[-1][0], end)
                else:
                    windows.append((t, end))
        return windows

    def _displaced_at(
        self,
        newer: list[tuple[tuple, str]],
        limit: int,
        old: str,
        windows: Mapping[str, list[tuple[datetime, datetime | None]]],
    ) -> tuple[str, datetime]:
        """When newer relations displaced an older one: the retiring relation and the earliest displacement time.

        @param newer (list[tuple[tuple, str]]): the newer relations' ranks and ids, oldest first.
        @param limit (int): the endpoint's max_count.
        @param old (str): the displaced relation's id.
        @param windows (Mapping[str, list[tuple[datetime, datetime | None]]]): validity windows for relations at
            the endpoint.
        @return (tuple[str, datetime]): the displacing relation id and the displacement time.
        """
        by = newer[limit - 1][1]
        at = newer[limit - 1][0][0]
        return self._overlap_before(newer, limit, old, windows, at) or (by, at)

    def _overlap_before(
        self,
        newer: list[tuple[tuple, str]],
        limit: int,
        old: str,
        windows: Mapping[str, list[tuple[datetime, datetime | None]]],
        at: datetime,
    ) -> tuple[str, datetime] | None:
        """Find the first time enough newer relations held the slot before an exclusive end.

        @param newer (list[tuple[tuple, str]]): the newer relations' ranks and ids, oldest first.
        @param limit (int): the endpoint's max_count.
        @param old (str): the relation that may be displaced.
        @param windows (Mapping[str, list[tuple[datetime, datetime | None]]]): validity windows at the endpoint.
        @param at (datetime): the exclusive end of the search.
        @return (tuple[str, datetime] | None): the displacing relation and time, or None without an overlap.
        """
        since = self._starts.get(old)
        if since is None or since >= at:
            return None
        active_ids: set[str] = set()
        for _, rid in newer:
            for s, e in windows.get(rid, ()):
                if s <= since and (e is None or since < e):
                    active_ids.add(rid)
                    break
        if len(active_ids) >= limit:
            valid = [rid for _, rid in newer if rid in active_ids]
            return valid[limit - 1], since
        events: dict[datetime, list[tuple[int, str]]] = {}
        for _, rid in newer:
            for s, e in windows.get(rid, ()):
                if since < s < at:
                    events.setdefault(s, []).append((1, rid))
                if e is not None and since < e < at:
                    events.setdefault(e, []).append((-1, rid))
        for t in sorted(events):
            changes = sorted(events[t], key=lambda x: x[0])
            for kind, rid in changes:
                if kind == 1:
                    active_ids.add(rid)
                else:
                    active_ids.discard(rid)
            if len(active_ids) >= limit:
                valid = [rid for _, rid in newer if rid in active_ids]
                return valid[limit - 1], t
        return None

    def check_withdrawals(
        self, ids: Collection[str], stated: Collection[str], ended: dict[str, tuple[str, datetime]]
    ) -> list[str]:
        """Keep an earlier displacement even when the rival was itself withdrawn, and find which withdrawals freed a
        slot: one that ended a candidate or its rival, or that kept a stated candidate below max_count newer ones.

        @param ids (Collection[str]): the candidates no longer stated after a deletion.
        @param stated (Collection[str]): the candidates still stated.
        @param ended (dict[str, tuple[str, datetime]]): their pending ends, shortened in place.
        @return (list[str]): the relations whose withdrawal freed a slot.
        """
        withdrawn = set(ids)
        rivals: dict[tuple[str, str, str], dict[str, tuple]] = {}
        for versions in self._versions.values():
            rel = max(versions, key=lambda v: v.revision)
            if _by_source(rel.invalidated_by):
                withdrawn.add(rel.id)
                for key, _ in _cap_slots(self._caps, rel.type, rel.from_entity, rel.to_entity):
                    rivals.setdefault(key, {})[rel.id] = (*self.rank(rel, restored=True), 0)
        newest = {rid: self._versions[rid][-1] for rid in [*ids, *stated] if rid in ended}
        slots = {rid: _cap_slots(self._caps, rel.type, rel.from_entity, rel.to_entity) for rid, rel in newest.items()}
        facts = {
            key: {**self._past.get(key, {}), **self._groups.get(key, {}), **rivals.get(key, {})}
            for found in slots.values()
            for key, _ in found
        }
        freed = []
        windows: dict[str, list[tuple[datetime, datetime | None]]] = {}
        gone = [rid for rid in ids if rid in ended]
        for rid in sorted(gone, key=lambda rid: (self.rank(newest[rid], restored=True), rid), reverse=True):
            for key, limit in slots[rid]:
                if key not in rivals:
                    continue
                newer = self._newer(facts[key], rid)
                windows.update((o, self._fact_windows(o, ended)) for _, o in newer if o not in windows)
                displaced = self._overlap_before(newer, limit, rid, windows, ended[rid][1])
                if displaced is not None:
                    ended[rid] = displaced
            by = ended[rid][0]
            if _by_source(by):
                freed.append(rid)
            elif by not in ended and by in withdrawn:
                freed.append(by)
        for rid in stated:
            above: list[str] = []
            for key, limit in slots.get(rid, ()):
                group = self._groups.get(key, {})
                newer = [o for _, o in self._newer(facts[key], rid)]
                if sum(o not in withdrawn and (o in slots or o in group) for o in newer) >= limit:
                    break
                above += newer
            else:
                freed += [o for o in above if o in withdrawn and (o not in ended or _by_source(ended[o][0]))]
        return _dedup_list(freed)

    def _shared_displacement(
        self,
        rid: str,
        by: str,
        found: tuple[str, datetime],
        key: tuple[str, str, str],
        retired: Mapping[str, tuple[str, datetime]],
    ) -> tuple[str, datetime]:
        """The earliest displacement of a retired relation across the endpoints its retiring relation shares with it.

        @param rid (str): the retired relation id.
        @param by (str): the relation that retired it.
        @param found (tuple[str, datetime]): the displacing relation id and time at the endpoint being settled.
        @param key (tuple[str, str, str]): the endpoint being settled.
        @param retired (Mapping[str, tuple[str, datetime]]): pending retirements from the current settle run.
        @return (tuple[str, datetime]): the displacing relation id and the earliest displacement time.
        """
        version = self._versions[rid][-1]
        for other, limit in _cap_slots(self._caps, version.type, version.from_entity, version.to_entity):
            facts = {**self._past.get(other, {}), **self._groups.get(other, {})}
            if other == key or by not in facts:
                continue
            newer = self._newer(facts, rid)
            if len(newer) < limit:
                continue
            windows = {fact: self._fact_windows(fact, retired) for fact in facts}
            displaced = self._displaced_at(newer, limit, rid, windows)
            if displaced[1] < found[1]:
                found = displaced
        return found

    def _seat(self, key: tuple[str, str, str], rid: str, rank: tuple) -> None:
        self._groups.setdefault(key, {})[rid] = rank
        self._past.get(key, {}).pop(rid, None)
        self._where.setdefault(rid, {})[key] = None

    @staticmethod
    def _newer(facts: dict[str, tuple], rid: str) -> list[tuple[tuple, str]]:
        mine = (facts[rid], rid)
        return sorted((facts[o], o) for o in facts if (facts[o], o) > mine)

    def _drop(self, rid: str) -> None:
        for key in self._where.pop(rid, {}):
            self._past.setdefault(key, {})[rid] = self._groups[key].pop(rid)

    def admit(
        self,
        rid: str,
        rtype: str,
        from_entity: str,
        to_entity: str,
        rank: tuple,
        *,
        certified: bool = False,
        recheck: bool = False,
        restored: bool = False,
    ) -> list[InsertWarning]:
        """Record a relation becoming current at every constrained endpoint.

        @param rid (str): the relation id.
        @param rtype (str): the normalized relation type.
        @param from_entity (str): the source entity id.
        @param to_entity (str): the destination entity id.
        @param rank (tuple): the relation's rank, from rank.
        @param certified (bool): whether the version becoming current is certified, which spares it in settle.
        @param recheck (bool): check limits even when the relation is already current.
        @param restored (bool): whether a retired version is being restored, which keeps its stored write time.
        @return (list[InsertWarning]): the warn-mode contradiction warnings.
        """
        if certified:
            self._certified.add(rid)
        else:
            self._certified.discard(rid)
        warnings: list[InsertWarning] = []
        slots = _cap_slots(self._caps, rtype, from_entity, to_entity)
        for key, limit in slots:
            group = self._groups.get(key, {})
            if self._mode == "supersede":
                self._dirty[key] = limit
                continue
            if (rid in group and not recheck) or len(group) + (rid not in group) <= limit:
                continue
            canonical, side, endpoint = key
            others = ", ".join(other for other in group if other != rid)
            message = (
                f"relation {rid} contradicts current {canonical} relation(s) {others} "
                f"at {side} entity {endpoint} (max_count {limit})"
            )
            if self._mode == "strict":
                count = len(group) + (rid not in group)
                raise ValidationError(
                    f"relation {rid} would exceed max_count {limit} for {canonical} at {side} entity {endpoint} "
                    f"(current: {others}); schema_mode 'strict' rejects it; use "
                    "contradiction='supersede' to retire the older relation instead",
                    code="schema_violation",
                    violations=[SchemaViolation(code="contradiction", message=message, item=rid, value=count)],
                )
            warnings.append(InsertWarning(code="contradiction", message=message))
        order = self._order.setdefault(rid, len(self._order) + 1)
        for key, _ in slots:
            self._seat(key, rid, (*rank, 0 if restored else order))
        return warnings

    def settle(self) -> tuple[dict[str, tuple[str, datetime]], list[InsertWarning]]:
        """Retire the oldest current relations beyond max_count at every endpoint a supersede-mode write touched.

        The current relations at an endpoint, the ones just written included, rank as rank orders them, then by
        their place in this write, then by relation id, and all but the newest max_count are retired, except a
        certified relation, which stays current with a "certified_kept" warning. A retired relation is invalidated
        by the fact that displaced it in time order, the max_count-th newer fact at the endpoint with retired
        history counted, at the time it displaced it (see _displaced_at). Each retired relation gets one warning:
        "contradiction_out_of_order" when it was written by this write after that fact was current, else
        "relation_superseded".

        @return (tuple[dict[str, tuple[str, datetime]], list[InsertWarning]]): each retired relation id with the
            id that invalidated it and when, and the warnings.
        """
        retired: dict[str, tuple[str, datetime]] = {}
        why: dict[str, tuple[tuple[str, str, str], int, str, bool]] = {}
        slots: list[InsertWarning | str] = []
        for key, limit in self._dirty.items():
            group = self._groups.get(key, {})
            facts = {**self._past.get(key, {}), **group}
            ranked = sorted(group, key=lambda o: (group[o], o), reverse=True)
            canonical, side, endpoint = key
            windows = {rid: self._fact_windows(rid, retired) for rid in facts}
            for old in ranked:
                newer = self._newer(facts, old)
                if len(newer) < limit:
                    continue
                if old in self._certified:
                    slots.append(
                        InsertWarning(
                            code="certified_kept",
                            message=f"relation {old} is certified, so it stays current beside newer {canonical} "
                            f"relations at {side} entity {endpoint} (max_count {limit})",
                        )
                    )
                    continue
                by, at = self._displaced_at(newer, limit, old, windows)
                if old not in retired:
                    slots.append(old)
                if old not in retired or at < retired[old][1]:
                    retired[old] = (by, at)
                    windows[old] = self._fact_windows(old, retired)
                    keeper = ranked[limit - 1] if len(ranked) >= limit else by
                    why[old] = (key, limit, keeper, facts[keeper][0] == facts[old][0])
            for rid in self._past.get(key, {}):
                newer = self._newer(facts, rid)
                if len(newer) < limit:
                    continue
                ended = retired.get(rid, self._ended.get(rid))
                if ended is None:
                    versions = self._versions.get(rid)
                    if not versions:
                        continue
                    last = versions[-1]
                    until, known = last.invalidated_at, last.invalidated_known_at
                    if until is None or known is None or until <= known:
                        continue
                    displaced = self._overlap_before(newer, limit, rid, windows, until)
                    if displaced is None:
                        continue
                    if rid in self._certified:
                        slots.append(
                            InsertWarning(
                                code="certified_kept",
                                message=f"relation {rid} is certified, so it stays current beside newer {canonical} "
                                f"relations at {side} entity {endpoint} (max_count {limit})",
                            )
                        )
                        continue
                    if rid not in retired:
                        slots.append(rid)
                    keeper = displaced[0]
                    why[rid] = (key, limit, keeper, facts[keeper][0] == facts[rid][0])
                else:
                    displaced = self._shared_displacement(
                        rid, ended[0], self._displaced_at(newer, limit, rid, windows), key, retired
                    )
                    if displaced == ended or (ended[0] not in facts and displaced[1] >= ended[1]):
                        continue
                retired[rid] = self._ended[rid] = displaced
                windows[rid] = self._fact_windows(rid, retired)
        warnings: list[InsertWarning] = []
        for slot in slots:
            if not isinstance(slot, str):
                warnings.append(slot)
                continue
            by = retired[slot][0]
            (canonical, side, endpoint), limit, keeper, tie = why[slot]
            self._drop(slot)
            if self._order.get(by, 0) < self._order.get(slot, 0):
                warnings.append(
                    InsertWarning(
                        code="contradiction_out_of_order",
                        message=f"relation {slot} "
                        + ("has the same effective time as, and was written before," if tie else "is older than")
                        + f" current {canonical} relation {keeper} at {side} entity {endpoint}, "
                        f"so {keeper} stays current",
                    )
                )
            else:
                warnings.append(
                    InsertWarning(
                        code="relation_superseded",
                        message=f"relation {slot} was superseded by {by}, a newer {canonical} relation "
                        f"at {side} entity {endpoint} (max_count {limit})",
                    )
                )
        self._dirty.clear()
        return retired, warnings


async def require_max_count(
    runner: GraphPrimitives,
    ns: str,
    caps: Mapping[str, RelationCap] | None,
    relations: Iterable[RelationInput],
    default_event_time: datetime | None,
    created_at: datetime,
) -> None:
    """Reject relations that would exceed a schema max_count, against the stored graph or each other, before writing.

    Strict schema mode runs this unless the contradiction mode is supersede, which resolves the conflict instead.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param caps (Mapping[str, RelationCap] | None): the max_count limits, or None without a schema.
    @param relations (Iterable[RelationInput]): the relations about to be written.
    @param default_event_time (datetime | None): fallback event time.
    @param created_at (datetime): timestamp of the planned write.
    @return (None): nothing; raises ValidationError on the first relation over a max_count.
    """
    keyed = []
    for rel in relations:
        rtype = _ids.normalize_rel_type(rel.type)
        keyed.append((rel.id or _ids.relation_id(rel.from_entity, rtype, rel.to_entity), rtype, rel))
    tracker, _ = await _contradiction_check(
        runner, ns, "strict", caps, [(rtype, rel.from_entity, rel.to_entity) for _, rtype, rel in keyed]
    )
    if tracker is None:
        return
    stored = await _current_relations(runner, ns, [(rid, rel) for rid, _, rel in keyed])
    retired_with_source = await _retired_with_source(runner, ns, stored)
    admitted: set[str] = set()
    for rid, rtype, rel in keyed:
        effective = aware(rel.event_time or default_event_time or created_at)
        edge = stored.get(rid)
        if edge is not None and rid not in admitted:
            prev = _relation_of(edge)
            if not prev.is_current and not _reasserts(prev, effective, retired_with_source):
                continue
        tracker.admit(rid, rtype, rel.from_entity, rel.to_entity, (effective,))
        admitted.add(rid)


def _retired(
    edge: dict, by: str | None, at: datetime, known: datetime, *, in_place: bool = False, judged: bool = False
) -> dict:
    """Mark a relation or preference version as no longer current.

    @param edge (dict): the edge row, current or already retired.
    @param by (str | None): the relation, preference, or source version that superseded it, or None for an explicit end.
    @param at (datetime): when the version ceased to be valid.
    @param known (datetime): when the retirement is written, for reads with known_at.
    @param in_place (bool): rewrite an already retired version under its own revision instead of adding one.
    @param judged (bool): mark the retirement as made by the LLM contradiction judge.
    @return (dict): the edge row with its version retired.
    """
    props = {
        **{k: v for k, v in edge["props"].items() if k != "invalidated_reason"},
        "is_current": False,
        "invalidated_at": to_iso(at),
        "invalidated_by": by,
        "invalidated_known_at": to_iso(known),
        **({"invalidated_reason": "judge"} if judged else {}),
    }
    if not edge["props"]["is_current"] and not in_place:
        props.update(
            revision=int(edge["props"]["revision"]) + 1,
            created_at=to_iso(known),
            event_time=edge["props"].get("event_time") or edge["props"]["created_at"],
        )
    return {**edge, "props": props}


async def _endpoint_edges(
    runner: GraphPrimitives,
    ns: str,
    caps: Mapping[str, RelationCap],
    ends: Iterable[tuple[str, str, str]],
    every: dict[str, list[dict]] | None = None,
    seen: set[tuple[str, str, str]] | None = None,
) -> dict[str, dict]:
    """Read the newest version of every relation at the constrained endpoints of some relations.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param caps (Mapping[str, RelationCap]): the schema's max_count limits by relation type.
    @param ends (Iterable[tuple[str, str, str]]): (normalized type, source id, destination id) of each relation.
    @param every (dict[str, list[dict]] | None): receives every version read, by relation id, when given.
    @param seen (set[tuple[str, str, str]] | None): the (side, endpoint, stored type) reads already made, which are
        skipped and added to.
    @return (dict[str, dict]): each relation's newest edge row by id, in read order.
    """
    found: dict[str, dict] = {}
    seen = set() if seen is None else seen
    for rtype, from_entity, to_entity in ends:
        cap = caps.get(rtype)
        for side, _ in cap.limits if cap else ():
            endpoint = from_entity if side == "from" else to_entity
            for stored in cap.types:
                if (side, endpoint, stored) in seen:
                    continue
                seen.add((side, endpoint, stored))
                anchor = {"from_id": endpoint} if side == "from" else {"to_id": endpoint}
                fetch = partial(runner.match_edges, ns, from_label=L_ENTITY, to_label=L_ENTITY, type=stored)
                for edge in await _paged(partial(fetch, **anchor), page=_BATCH):
                    _keep_newest(found, edge)
                    if every is not None:
                        every.setdefault(edge["props"]["id"], []).append(edge)
    return found


async def _contradiction_check(
    runner: GraphPrimitives,
    ns: str,
    contradiction: str,
    caps: Mapping[str, RelationCap] | None,
    ends: Iterable[tuple[str, str, str]],
    drop: Collection[str] = (),
) -> tuple[Contradictions | None, dict[str, dict]]:
    """Prepare the contradiction check for a write, reading the current relations it can conflict with.

    Under supersede it also reads, and locks, the other endpoint of each relation that a relation with the same
    endpoints retired, since that endpoint can have displaced it earlier.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param contradiction (str): "off", "warn", "supersede", or "strict".
    @param caps (Mapping[str, RelationCap] | None): the max_count limits, or None without a schema.
    @param ends (Iterable[tuple[str, str, str]]): (normalized type, source id, destination id) of each write.
    @param drop (Collection[str]): the ids of relations that no longer count, current or retired.
    @return (tuple[Contradictions | None, dict[str, dict]]): the tracker, or None when off, and each relation's
        newest edge row at the constrained endpoints by id, current or retired, in read order.
    """
    if contradiction == "off" or not caps:
        return None, {}
    ends = list(ends)
    every: dict[str, list[dict]] = {}
    seen: set[tuple[str, str, str]] = set()
    found = await _endpoint_edges(runner, ns, caps, ends, every, seen)
    if contradiction == "supersede":
        shared = [
            (e["type"], e["from_id"], e["to_id"])
            for e in found.values()
            if not e["props"]["is_current"]
            and (twin := found.get(e["props"].get("invalidated_by")))
            and (twin["from_id"], twin["to_id"]) == (e["from_id"], e["to_id"])
            and len(_cap_slots(caps, e["type"], e["from_id"], e["to_id"])) > 1
        ]
        for eid in sorted(set(_relation_lock_ids(caps, shared)) - set(_relation_lock_ids(caps, ends))):
            await runner.lock_node(ns, L_ENTITY, eid)
        found = {**found, **await _endpoint_edges(runner, ns, caps, shared, every, seen)}
    counted = [e for rid, e in found.items() if rid not in drop]
    current = [_relation_of(e) for e in counted if e["props"]["is_current"]]
    history = [
        _relation_of(e)
        for e in counted
        if not e["props"]["is_current"]
        and e["props"].get("invalidated_at")
        and not _by_source(e["props"].get("invalidated_by"))
    ]
    versions = {rid: [_relation_of(e) for e in edges] for rid, edges in every.items()}
    return Contradictions(caps, contradiction, current, history, versions), found


async def rival_relations(
    runner: GraphPrimitives,
    ns: str,
    written: Iterable[Relation],
    caps: Mapping[str, RelationCap] | None,
    limit: int,
) -> dict[str, list[dict]]:
    """Find the older current relations each written relation may make untrue, for a judge to rule on.

    A rival shares the written relation's source entity and either its type with another destination, or its
    destination with another type. It took effect no later than the written relation and is not part of the same
    write. A written relation whose type carries a max_count has none, since the cardinality rule already settled
    it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param written (Iterable[Relation]): the relations a write just stored.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits by relation type.
    @param limit (int): the most rivals to list per relation, lowest id first.
    @return (dict[str, list[dict]]): each written relation id with a rival, mapped to the rivals' edge rows.
    """
    fresh = [r for r in written if r.is_current and r.type not in (caps or {})]
    batch = {r.id for r in written}
    current: dict[str, list[dict]] = {}
    for source in _dedup_list(r.from_entity for r in fresh):
        found: dict[str, dict] = {}
        fetch = partial(runner.match_edges, ns, from_label=L_ENTITY, to_label=L_ENTITY, from_id=source)
        for edge in await _paged(fetch, page=_BATCH):
            _keep_newest(found, edge)
        current[source] = [e for _, e in sorted(found.items()) if e["props"]["is_current"]]
    out: dict[str, list[dict]] = {}
    for rel in fresh:
        rivals = [
            e
            for e in current[rel.from_entity]
            if e["props"]["id"] not in batch
            and ((e["type"] == rel.type) != (e["to_id"] == rel.to_entity))
            and effective_time(_relation_of(e)) <= effective_time(rel)
        ]
        if rivals:
            out[rel.id] = rivals[:limit]
    return out


async def retire_relations(
    runner: GraphPrimitives,
    ns: str,
    retirements: Iterable[tuple[dict, str | None, datetime]],
    known: datetime,
    *,
    judged: bool = False,
) -> list[Relation]:
    """Retire current relations, each once, by the first retirement named for it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param retirements (Iterable[tuple[dict, str | None, datetime]]): each current edge row with what retired it (a
        relation or source version id, or None for an end) and when.
    @param known (datetime): the timestamp of the write that retires them.
    @param judged (bool): mark the retirements as made by the LLM contradiction judge.
    @return (list[Relation]): the retired versions.
    """
    gone: dict[str, dict] = {}
    for edge, by, at in retirements:
        gone.setdefault(edge["props"]["id"], _retired(edge, by, at, known, judged=judged))
    rows = [(e["type"], e["from_id"], e["to_id"], e["props"]) for e in gone.values()]
    await _precheck_edges(runner, ns, L_ENTITY, L_ENTITY, rows)
    if rows:
        await schedule(runner, ns, [props for *_, props in rows])
        await runner.create_edges(ns, L_ENTITY, L_ENTITY, rows)
    return [_relation_of(e) for e in gone.values()]


def _clear_older_pointers(every: dict[str, list[dict]], newest: dict[str, dict], gone: set[str]) -> list[tuple]:
    """Edge rows for the older revisions a deleted relation retired, with that retirement taken off.

    A revision that a later revision replaced is not retired by anything, so a pointer from it to a relation that
    no longer exists would outlive that relation.

    @param every (dict[str, list[dict]]): every version read by _endpoint_edges, by relation id.
    @param newest (dict[str, dict]): each relation's newest edge row, by id.
    @param gone (set[str]): ids of the deleted relations.
    @return (list[tuple]): the rewritten edge rows.
    """
    cleared = {
        (rid, v["props"]["revision"]): (
            v["type"],
            v["from_id"],
            v["to_id"],
            {**v["props"], "invalidated_at": None, "invalidated_by": None, "invalidated_known_at": None},
        )
        for rid, versions in every.items()
        for v in versions
        if v is not newest[rid] and v["props"].get("invalidated_by") in gone
    }
    return list(cleared.values())


async def _apply_withdrawals(
    runner: GraphPrimitives,
    ns: str,
    erasing: str,
    ids: list[str],
    tracker: Contradictions,
    ended: dict[str, tuple[str, datetime]],
) -> list[str]:
    """End a displaced relation at its last withdrawal unless a surviving rival displaced it earlier.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param erasing (str): the source being erased, or empty for a plain deletion.
    @param ids (list[str]): relations displaced at the deleted endpoint.
    @param tracker (Contradictions): the settled endpoint and its history.
    @param ended (dict[str, tuple[str, datetime]]): the displacements to correct with source retirements.
    @return (list[str]): the relations whose withdrawal freed a slot.
    """
    stated = await _stated_elsewhere(runner, ns, erasing, ids)
    withdrawn = [rid for rid in ids if rid not in stated]
    if not withdrawn:
        return []
    rows = await _nodes_where(runner, ns, L_EVIDENCE, "target_id", withdrawn)
    by_hand = [row for row in rows if is_hand(row)]
    rows = [row for row in rows if not is_hand(row) and row["source_id"] != erasing]
    versions = await _evidence_versions(runner, ns, rows)
    latest: dict[str, tuple[datetime, datetime, str]] = {}
    for row in rows:
        rid = row["target_id"]
        version = versions[row["source_version"]]
        history = _stored_json(version, "replacements_json", [], list)
        when = _parse_iso(version["replaced_at"])
        known = _parse_iso(history[-1]["known_at"]) if history else when
        latest[rid] = max(latest.get(rid, (_NEVER, _NEVER, "")), (known, when, version["replaced_by"]))
    for rid, (_, when, by) in latest.items():
        if any(row["target_id"] == rid and hand_stands(row, when) for row in by_hand):
            continue
        if rid not in ended or when < ended[rid][1]:
            ended[rid] = by, when
    return tracker.check_withdrawals(withdrawn, [rid for rid in ids if rid in stated], ended)


async def resettle_endpoints(
    runner: GraphPrimitives,
    ns: str,
    moved: Iterable[dict],
    caps: Mapping[str, RelationCap] | None,
    at: datetime,
    *,
    in_place: bool = False,
    only: Callable[[list[str]], Awaitable[Collection[str]]] | None = None,
    keep: Collection[str] = (),
    kept: bool = False,
    back: Iterable[dict] = (),
    deleting: str | None = None,
    overrides: Mapping[str, dict] | None = None,
) -> int:
    """Settle again each max_count endpoint a deleted or moved relation sat at, as supersede would settle it now.

    A relation that comes back is a new revision, with a bounded interval when a future rival still displaces it.
    With in_place the retired version becomes current again under its own revision, and one another relation still
    retires keeps its revision with the new pointer. A relation only turns away no longer displaces the others,
    unless keep names it. With kept, the moved relations stay as retired versions, so one that comes back starts no
    earlier than the latest end of a moved relation at its slot, or of the moved relation its invalidated_by names.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param moved (Iterable[dict]): the edge rows of the deleted relations, read before they were deleted, or of the
        new versions of the moved ones.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @param at (datetime): the write's timestamp, the created_at of each restored revision.
    @param in_place (bool): undo a retirement inside the version list instead of adding a revision, as unmerge does.
    @param only (Callable[[list[str]], Awaitable[Collection[str]]] | None): given the ids that would come back, reads
        those that may, or None for any.
    @param keep (Collection[str]): the ids only turns away that a source still states.
    @param kept (bool): the moved relations were retired, not deleted.
    @param back (Iterable[dict]): the newest edge rows of other retired relations to bring back as well.
    @param deleting (str | None): on deletion, the erased source id or empty string. None for moves and retirements.
    @param overrides (Mapping[str, dict] | None): pending source version rows keyed by id.
    @return (int): how many relations came back.
    """
    caps = caps or {}
    back = list(back)
    moved = list(moved)
    ends_at = {e["props"]["id"]: from_iso(e["props"].get("invalidated_at")) or _NEVER for e in moved if kept}
    moved = [e for e in moved if _cap_slots(caps, e["type"], e["from_id"], e["to_id"])]
    if not moved and not back:
        return 0
    ends = _dedup_list(end for edge in [*moved, *back] for end in (edge["from_id"], edge["to_id"]))
    await _lock_nodes(runner, ns, L_ENTITY, ends)
    every: dict[str, list[dict]] = {}
    found = await _endpoint_edges(runner, ns, caps, [(e["type"], e["from_id"], e["to_id"]) for e in moved], every)
    members: dict[tuple[str, str, str], set[str]] = {}
    for edge in [*moved, *found.values()]:
        for key, _ in _cap_slots(caps, edge["type"], edge["from_id"], edge["to_id"]):
            members.setdefault(key, set()).add(edge["props"]["id"])
    freed = {key for edge in moved for key, _ in _cap_slots(caps, edge["type"], edge["from_id"], edge["to_id"])}
    moved_ids = {edge["props"]["id"] for edge in moved}
    stale = [
        edge
        for edge in found.values()
        if edge["props"]["id"] not in moved_ids
        and not edge["props"]["is_current"]
        and edge["props"].get("invalidated_at")
        and any(
            key in freed and edge["props"].get("invalidated_by") in members[key]
            for key, _ in _cap_slots(caps, edge["type"], edge["from_id"], edge["to_id"])
        )
    ]
    stale += [e for e in back if e["props"]["id"] not in {s["props"]["id"] for s in stale}]
    drop: set[str] = set()
    if only is not None and stale:
        allowed = await only([e["props"]["id"] for e in stale])
        drop = {e["props"]["id"] for e in stale if e["props"]["id"] not in allowed} - set(keep)
        stale = [e for e in stale if e["props"]["id"] in allowed]
    older = _clear_older_pointers(every, found, {e["props"]["id"] for e in moved}) if in_place else []
    if not stale:
        if older:
            await runner.create_edges(ns, L_ENTITY, L_ENTITY, older)
        return 0
    ends = [(e["type"], e["from_id"], e["to_id"]) for e in stale]
    tracker, found = await _contradiction_check(runner, ns, "supersede", caps, ends, drop)
    ended: dict[str, tuple[str, datetime]] = {}
    if tracker is not None:
        for edge in stale:
            rel = _relation_of(edge)
            tracker.admit(
                rel.id, rel.type, rel.from_entity, rel.to_entity, tracker.rank(rel, restored=True), restored=True
            )
        ended, _ = tracker.settle()
    candidates = [e["props"]["id"] for e in stale] if deleting is not None else []
    withdrawn = []
    if deleting is not None and tracker is not None:
        withdrawn = await _apply_withdrawals(runner, ns, deleting, candidates, tracker, ended)
    until: dict[tuple[str, str, str], datetime] = {}
    for edge in moved if kept else ():
        if edge["props"].get("invalidated_at"):
            end = aware(from_iso(edge["props"]["invalidated_at"]))
            for key, _ in _cap_slots(caps, edge["type"], edge["from_id"], edge["to_id"]):
                until[key] = max(until.get(key, end), end)
    rows = []
    starts: dict[str, datetime] = {}
    explicit_ends: dict[str, datetime] = {}
    for edge in stale:
        rel = _relation_of(edge)
        slots = _cap_slots(caps, edge["type"], edge["from_id"], edge["to_id"])
        start = max(
            effective_time(rel),
            ends_at.get(edge["props"].get("invalidated_by"), _NEVER),
            *(until.get(k, _NEVER) for k, _ in slots),
        )
        starts[rel.id] = start
        history = every.get(rel.id)
        if history is None:
            history = await _typed_edge_versions(runner, ns, rel.id, _is_relation_type)
        scheduled_end = _scheduled_explicit_end(map(_relation_of, history))
        explicit = scheduled_end.invalidated_at if scheduled_end is not None else None
        if explicit is not None:
            explicit_ends[rel.id] = explicit
        if rel.id in ended:
            continue
        sources = await _relation_source_count(runner, ns, rel, overrides=overrides)
        if in_place:
            props = {
                **edge["props"],
                "source_count": sources,
                "is_current": True,
                "invalidated_at": None,
                "invalidated_by": None,
                "invalidated_known_at": None,
            }
        else:
            props = encode_relation_props(
                ns=ns,
                id=rel.id,
                revision=rel.revision + 1,
                properties=rel.properties,
                event_time=start,
                created_at=at,
                is_current=True,
                source_count=sources,
            )
        if explicit is not None:
            props.update(
                is_current=False,
                invalidated_at=to_iso(explicit),
                invalidated_by=None,
                invalidated_known_at=to_iso(at),
            )
        rows.append((edge["type"], edge["from_id"], edge["to_id"], props))
    restored = len(rows)
    rows += older
    for rid, (by, when) in ended.items():
        edge = found[rid]
        explicit = explicit_ends.get(rid)
        retirer: str | None = by
        if explicit is not None and explicit <= when:
            retirer, when = None, explicit
        if (retirer, to_iso(when)) != (edge["props"].get("invalidated_by"), edge["props"].get("invalidated_at")):
            gone = _retired(edge, retirer, when, at, in_place=in_place)
            start = starts.get(rid)
            previous_end = from_iso(edge["props"].get("invalidated_at"))
            if kept and not in_place and start is not None and previous_end is not None and previous_end <= start:
                if when <= start:
                    continue
                gone["props"]["event_time"] = to_iso(start)
                restored += 1
            rows.append((gone["type"], gone["from_id"], gone["to_id"], gone["props"]))
    await _precheck_edges(runner, ns, L_ENTITY, L_ENTITY, rows)
    if rows:
        await schedule(runner, ns, [props for *_, props in rows])
        await runner.create_edges(ns, L_ENTITY, L_ENTITY, rows)
    if withdrawn and deleting is not None:
        stated = partial(_stated_elsewhere, runner, ns, deleting)
        restored += await _resettle_retired(runner, ns, withdrawn, caps, at, stated, ended=bool(deleting))
    if deleting is not None and restored:
        await recount_sources(runner, ns, candidates)
    return restored


async def restore_stated(
    runner: GraphPrimitives,
    ns: str,
    source_id: str,
    retired: Iterable[str],
    written: list[Relation],
    caps: Mapping[str, RelationCap] | None,
    at: datetime,
    overrides: Mapping[str, dict] | None = None,
) -> list[Relation]:
    """Settle again the endpoints of relations a source version retired, restoring what it or another source states.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @param retired (Iterable[str]): the ids of the relations the source version retired.
    @param written (list[Relation]): the relations the insert wrote from the source version, in input order.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @param at (datetime): the write's timestamp, the created_at of each restored revision.
    @param overrides (Mapping[str, dict] | None): pending source version rows keyed by id.
    @return (list[Relation]): the written relations, each read again when it came back.
    """
    stated = {r.id for r in written if r.invalidated_known_at == at or _reasserts(r, aware(r.event_time or at))}

    async def allowed(ids: list[str]) -> set[str]:
        return stated | await _stated_elsewhere(runner, ns, source_id, ids)

    if not await _resettle_retired(runner, ns, retired, caps, at, allowed, {r.id for r in written}, overrides):
        return written
    return [await _newest_relation(runner, ns, rel.id) for rel in written]


async def _resettle_retired(
    runner: GraphPrimitives,
    ns: str,
    retired: Iterable[str],
    caps: Mapping[str, RelationCap] | None,
    at: datetime,
    only: Callable[[list[str]], Awaitable[Collection[str]]],
    keep: Collection[str] = (),
    overrides: Mapping[str, dict] | None = None,
    ended: bool = False,
) -> int:
    """Settle again the max_count endpoints of some retired relations, read by id (see resettle_endpoints), and bring
    back what they had retired outside those endpoints, as the LLM judge does.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param retired (Iterable[str]): the retired relation ids.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None to settle nothing.
    @param at (datetime): the write's timestamp, the created_at of each restored revision.
    @param only (Callable[[list[str]], Awaitable[Collection[str]]]): given the ids that would come back, reads those
        that may.
    @param keep (Collection[str]): the ids only turns away that a source still states.
    @param overrides (Mapping[str, dict] | None): pending source version rows keyed by id.
    @param ended (bool): read only ended versions (see retired_by).
    @return (int): how many relations came back.
    """
    if caps is None:
        return 0
    edges = [max(found, key=_revision) for found in (await _relation_versions(runner, ns, list(retired))).values()]
    for eid in sorted({e["from_id"] for e in edges}):
        await runner.lock_node(ns, L_ENTITY, eid)
    back = await _freed_by(runner, ns, edges, only, ended)
    return await resettle_endpoints(
        runner, ns, edges, caps, at, only=only, keep=keep, kept=True, back=back, overrides=overrides
    )


async def _freed_by(
    runner: GraphPrimitives,
    ns: str,
    gone: list[dict],
    only: Callable[[list[str]], Awaitable[Collection[str]]],
    ended: bool = False,
) -> list[dict]:
    """Find the relations some withdrawn relations had retired. One that may not come back is withdrawn too, so those
    it had retired are looked at next, named as retired by the relation withdrawn first.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param gone (list[dict]): the edge rows of the withdrawn relations.
    @param only (Callable[[list[str]], Awaitable[Collection[str]]]): given the ids that would come back, reads those
        that may.
    @param ended (bool): read only ended versions (see retired_by).
    @return (list[dict]): the newest edge rows of the retired relations, with those that may not come back.
    """
    roots = {e["props"]["id"]: e["props"]["id"] for e in gone}
    back: list[dict] = []
    while gone:
        found = []
        for edge in await retired_by(runner, ns, gone, {e["props"]["id"] for e in gone}, ended):
            if edge["props"]["id"] not in roots:
                root = roots[edge["props"]["id"]] = roots[edge["props"]["invalidated_by"]]
                found.append({**edge, "props": {**edge["props"], "invalidated_by": root}})
        allowed = await only([e["props"]["id"] for e in found]) if found else ()
        back += found
        gone = [e for e in found if e["props"]["id"] not in allowed]
    return back


def _successors(edges: Iterable[dict]) -> dict[str, str | None]:
    """Tell what stands in for each relation about to be deleted in the retirements that name it.

    @param edges (Iterable[dict]): the newest edge rows of the relations.
    @return (dict[str, str | None]): each relation id to the kept relation that retired it, directly or through other
        deleted ones, or None when it was withdrawn. One that relations.end ended is left out.
    """
    by_id = {e["props"]["id"]: e["props"] for e in edges}
    out: dict[str, str | None] = {}
    for rid, props in by_id.items():
        by = props.get("invalidated_by")
        if props["is_current"] or _by_source(by):
            out[rid] = None
        elif by and by not in by_id:
            out[rid] = by
    while more := {
        rid: out[props["invalidated_by"]]
        for rid, props in by_id.items()
        if rid not in out and props["invalidated_by"] in out
    }:
        out.update(more)
    return out


async def retired_by(
    runner: GraphPrimitives, ns: str, deleted: Iterable[dict], ids: Collection[str], ended: bool = False
) -> list[dict]:
    """The newest versions of the relations at some deleted relations' endpoints that one of the given ids retired.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param deleted (Iterable[dict]): the edge rows of the deleted relations, each with its id, type, and endpoints.
    @param ids (Collection[str]): the relation ids whose retirements to find.
    @param ended (bool): read only the ended versions at the endpoints, then the newest of the relations found.
    @return (list[dict]): the retired edge rows, by id.
    """
    deleted = list(deleted)
    filters: dict[str, Any] = {"equals": {"is_current": False}} if ended else {}
    found: dict[str, dict] = {}
    for side, end in (("from_in", "from_id"), ("to_in", "to_id")):
        anchors = _dedup_list(e[end] for e in deleted)
        for edge in await _edges_into(runner, ns, L_ENTITY, L_ENTITY, side, anchors, **filters):
            if _is_relation_type(edge["type"]):
                _keep_newest(found, edge)
    retired = [
        edge
        for rid, edge in sorted(found.items())
        if rid not in ids and not edge["props"]["is_current"] and edge["props"].get("invalidated_by") in ids
    ]
    if not ended or not retired:
        return retired
    versions = await _relation_versions(runner, ns, [edge["props"]["id"] for edge in retired])
    return [e for e in retired if _revision(e) == max(map(_revision, versions[e["props"]["id"]]))]


async def repoint_retired(
    runner: GraphPrimitives, ns: str, deleted: Iterable[dict], moved: Mapping[str, str], ended: bool = False
) -> None:
    """Re-point the relations some deleted relations had retired to the ids those relations moved to, in place.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param deleted (Iterable[dict]): the edge rows of the deleted relations, each with its id, type, and endpoints.
    @param moved (Mapping[str, str]): each deleted relation id to the id it moved to.
    @param ended (bool): read only ended versions (see retired_by).
    @return (None): nothing.
    """
    rows = [
        (
            edge["type"],
            edge["from_id"],
            edge["to_id"],
            {**edge["props"], "invalidated_by": moved[edge["props"]["invalidated_by"]]},
        )
        for edge in await retired_by(runner, ns, deleted, moved, ended)
    ]
    await _precheck_edges(runner, ns, L_ENTITY, L_ENTITY, rows)
    if rows:
        await runner.create_edges(ns, L_ENTITY, L_ENTITY, rows)


def _fold_relations(
    keyed: list[tuple[str, str, RelationInput, list[Evidence], list[list[str]] | None]],
    default_event_time: datetime | None,
) -> list[tuple[str, str, RelationInput, list[Evidence], list[list[str]] | None]]:
    """Fold the inputs that share a relation id into one input per id, ending where applying them in turn would.

    Later properties overwrite earlier ones and keep their None values so a stored key is still removed, the newest
    named event time wins, and the evidence records and their statements are joined in input order.

    @param keyed (list[tuple]): each input as (id, type, relation, evidence, statements per evidence record or None).
    @param default_event_time (datetime | None): the event time an input without one is written at.
    @return (list[tuple]): one entry per distinct id, in last-appearance order.
    """
    folded: dict[str, tuple[str, str, RelationInput, list[Evidence], list[list[str]] | None]] = {}
    for rid, rtype, rel, evidence, statements in keyed:
        if rid not in folded:
            folded[rid] = (rid, rtype, rel, list(evidence), None if statements is None else list(statements))
            continue
        _, _, first, joined, joined_via = folded.pop(rid)
        named = rel.event_time if rel.event_time is not None else default_event_time
        merged = first.model_copy(
            update={
                "properties": {**_canon_props(first.properties), **_canon_props(rel.properties)},
                "event_time": first.event_time if named is None else named,
            }
        )
        joined.extend(evidence)
        if joined_via is not None and statements is not None:
            joined_via.extend(statements)
        folded[rid] = (rid, rtype, merged, joined, joined_via)
    return list(folded.values())


def _corrected_away(named: datetime, versions: Iterable[Relation | Preference]) -> bool:
    """Report whether the newest version that ever had a start had it corrected away.

    @param named (datetime): the start an insert gives.
    @param versions (Iterable[Relation | Preference]): every version of the relation or preference.
    @return (bool): True when the insert restates a start known to be wrong.
    """
    start = to_iso(named)
    for version in sorted(versions, key=lambda v: v.revision, reverse=True):
        if to_iso(version.event_time) == start:
            return False
        if any(to_iso(c.event_time) == start for c in version.corrections):
            return True
    return False


async def _corrected_relations(
    runner: GraphPrimitives, ns: str, stored: Mapping[str, dict], starts: Mapping[str, datetime | None]
) -> dict[str, datetime | None]:
    """Find the stored relations an insert restates with a start that was corrected away.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param stored (Mapping[str, dict]): the newest edge of each stored relation by id.
    @param starts (Mapping[str, datetime | None]): the start the insert gives each relation.
    @return (dict[str, datetime | None]): the stored start each of those relations keeps, by id.
    """
    held = {rid: _relation_of(edge).event_time for rid, edge in stored.items()}
    differ = {
        rid: at for rid, at in starts.items() if rid in held and at is not None and to_iso(at) != to_iso(held[rid])
    }
    versions = await _relation_versions(runner, ns, list(differ)) if differ else {}
    return {rid: held[rid] for rid, edges in versions.items() if _corrected_away(differ[rid], map(_relation_of, edges))}


async def upsert_relations(
    runner: GraphPrimitives,
    ns: str,
    items: list[tuple[RelationInput, list[Evidence]]],
    *,
    default_event_time: datetime | None,
    created_at: datetime,
    contradiction: str = "off",
    caps: Mapping[str, RelationCap] | None = None,
    warnings: list[InsertWarning] | None = None,
    via: list[list[list[str]]] | None = None,
    returned: Collection[str] = frozenset(),
    resaved: Collection[str] = (),
    unfinished: Collection[str] = (),
    dry_run: bool = False,
    values: list[list[Mapping[str, Any]]] | None = None,
    replaces: Mapping[str, str | None] | None = None,
    moving: bool = False,
    first: bool = False,
    evidence_first: bool = False,
) -> list[Relation]:
    """Insert-semantics upsert of many relations: merge properties, versioning on change, recording evidence.

    Relations are read and written in batches; inputs that share an id are folded into one input first, so a
    repeated id writes at most one new revision, and replaying the same inputs writes none. A relation invalidated
    by a contradiction is reasserted, as a new current revision, by an input whose effective time is at or after its
    invalidation; an earlier input restates history and leaves it retired. An input that gives a start a correction
    replaced keeps the corrected one (see correct_relation).
    A superseded relation is retired in place: its version keeps its revision and gains invalidated_at and
    invalidated_by, so the version list shows exactly the writes that happened. In supersede mode each constrained
    endpoint the batch touches is settled once after the whole batch (see Contradictions.settle): an input older than
    the relations it conflicts with is written already invalidated. The versions go out in one write with every
    version that is not current ahead of the current ones, so a write cut off part way can leave an endpoint with no
    current relation, which running the insert again completes, and never with more than max_count. A new relation
    starts with the
    certifications its input lists, while a stored one keeps its own. A new revision of a certified relation
    is not certified, and a certified_dropped warning says so; the superseded version keeps the certification, ended
    at the write.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param items (list[tuple[RelationInput, list[Evidence]]]): relations to upsert with their evidence, in order.
    @param default_event_time (datetime | None): fallback event time.
    @param created_at (datetime): timestamp.
    @param contradiction (str): "off", "warn", or "supersede", applied where caps set a max_count.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits by relation type.
    @param warnings (list[InsertWarning] | None): receives the contradiction warnings.
    @param via (list[list[list[str]]] | None): for each input, each evidence record's statements (see _plan_evidence);
        None for all direct.
    @param returned (Collection[str]): the ids the source states again after its current text dropped them (see
        returned_targets); one a rival retired comes back even when nothing about it changed,
        starting at the write when its stored start is before that retirement.
    @param unfinished (Collection[str]): the ids the source already supports, which are in returned only to finish a
        stopped write.
    @param resaved (Collection[str]): the ids retired along with a source version that is current again, which come
        back as they do when its text is saved again.
    @param dry_run (bool): compute relation versions without writing them.
    @param values (list[list[Mapping[str, Any]]] | None): for each input, each evidence record's stated values (see
        stated_values); None records each input's own properties.
    @param replaces (Mapping[str, str | None] | None): each stored relation the caller is about to delete to the input
        id it moves to, or None when nothing replaces it. One counts toward max_count only when it joins a relation
        that was already current, so the endpoint keeps the place it held.
    @param moving (bool): the evidence moves from other relations (see _plan_evidence).
    @param evidence_first (bool): write the evidence before the relations, for a caller that recounts what a stopped
        write left (see SelfGraph._apply_facts).
    @param first (bool): the evidence is from a source with none stored, so it is not looked for, and the caller reads
        no returned relation, so none is decoded.
    @return (list[Relation]): each input's stored version, in input order, or none when first.
    """
    inputs = []
    gave: dict[str, list[Mapping[str, Any]]] = {}
    for position, (rel, evidence) in enumerate(items):
        _validate_own_id("relation", rel.id)
        rtype = _ids.normalize_rel_type(rel.type)
        _reject_reserved_rel_type(rtype, rtype)
        rid = rel.id or _ids.relation_id(rel.from_entity, rtype, rel.to_entity)
        inputs.append((rid, rtype, rel, evidence, None if via is None else via[position]))
        own = [stated_values(rel.properties)] * len(evidence)
        gave.setdefault(rid, []).extend(own if values is None else values[position])
    folded = _fold_relations(inputs, default_event_time)
    keyed = [(rid, rtype, rel, evidence) for rid, rtype, rel, evidence, _ in folded]
    await _lock_nodes(
        runner,
        ns,
        L_ENTITY,
        _relation_lock_ids(caps, [(rtype, rel.from_entity, rel.to_entity) for _, rtype, rel, _ in keyed]),
    )
    rids = _dedup_list(rid for rid, *_ in keyed)
    claims = {rid: _take_claim(runner, ns, rid) for rid in rids}
    stored = await _current_relations(runner, ns, [(rid, rel) for rid, _, rel, _ in keyed])
    for rid, edge in stored.items():
        if edge["props"]["is_current"]:
            _found_current(claims[rid])
    joined = {rid for rid, edge in stored.items() if edge["props"]["is_current"]}
    starts = {rid: default_event_time if rel.event_time is None else rel.event_time for rid, _, rel, _ in keyed}
    drop = {old for old, new in (replaces or {}).items() if new not in joined}
    records, counts = await _plan_evidence(
        runner,
        ns,
        [(rid, ev) for rid, _, _, evidence in keyed for ev in evidence],
        new_targets=set(rids) - set(stored),
        via=None if via is None else [records for *_, item in folded for records in item],
        held={rid: _relation_of(edge).source_count for rid, edge in stored.items()},
        stored_props={rid: edge["props"] for rid, edge in stored.items()},
        values=[v for rid, *_ in keyed for v in gave[rid]],
        moving=moving,
        at=created_at,
        current={rid: _relation_of(edge) for rid, edge in stored.items()},
        first=first,
        starts=None if moving or values is not None else starts,
        returned=set(returned).difference(unfinished),
    )
    tracker, existing = await _contradiction_check(
        runner, ns, contradiction, caps, [(rtype, rel.from_entity, rel.to_entity) for _, rtype, rel, _ in keyed], drop
    )

    current: dict[str, dict] = dict(stored)
    writes: dict[tuple[str, int], dict] = {}
    retires: dict[tuple[str, int], dict] = {}
    out: list[tuple[str, int, Relation | None]] = []
    moved: dict[str, None] = {}
    starts.update(await _corrected_relations(runner, ns, stored, starts))
    retired_with_source = await _retired_with_source(runner, ns, stored) | set(resaved)
    for rid, rtype, rel, _ in keyed:
        named = starts[rid]
        edge = current.get(rid)
        write = True
        if edge is None:
            event_time = named
            props = encode_relation_props(
                ns=ns,
                id=rid,
                revision=1,
                properties=_merge_props(None, rel.properties),
                event_time=event_time,
                created_at=created_at,
                is_current=True,
                source_count=counts.pop(rid, 0),
            )
            props.update(_inserted_certifications(rel))
            edge = {"props": props, "from_id": rel.from_entity, "to_id": rel.to_entity, "type": rtype}
        else:
            _require_same_ends(
                rid, (edge["from_id"], edge["type"], edge["to_id"]), (rel.from_entity, rtype, rel.to_entity)
            )
            prev = _relation_of(edge)
            if not prev.is_current and prev.invalidated_at is None:
                _require_unshared(claims[rid], rid, "relation")
            returns = named is None and rid in returned and not prev.is_current
            event_time = _inherited_start(prev, contradiction, returns, created_at) if named is None else named
            effective = aware(event_time or created_at)
            sources = await _relation_source_count(runner, ns, prev, counts)
            merged_properties = _merge_props(prev.properties, rel.properties)
            reassert = _reasserts(prev, effective, retired_with_source)
            unchanged = _json_equal(prev.properties, merged_properties) and to_iso(prev.event_time) == to_iso(
                event_time
            )
            if (
                unchanged
                and prev.invalidated_at is not None
                and not returns
                and not _by_source(prev.invalidated_by)
                and contradiction == "supersede"
                and (named is None or effective == prev.invalidated_at)
            ):
                reassert = False
            if (
                event_time is not None
                and to_iso(prev.event_time) != to_iso(event_time)
                and (
                    prev.is_current
                    or (not reassert and effective < effective_time(prev))
                    or effective == prev.invalidated_at
                )
            ):
                moved[rid] = None
            if unchanged and not reassert:
                write = sources != prev.source_count
                props = {**edge["props"], "source_count": sources}
            else:
                if prev.is_current:
                    writes[(rid, prev.revision)] = {
                        **edge["props"],
                        **_certifications(prev, created_at),
                        "is_current": False,
                    }
                if prev.is_current and prev.certified_at is not None and warnings is not None:
                    warnings.append(_certified_dropped(rid))
                props = encode_relation_props(
                    ns=ns,
                    id=rid,
                    revision=prev.revision + 1,
                    properties=merged_properties,
                    event_time=event_time,
                    created_at=created_at,
                    is_current=prev.is_current or reassert,
                    source_count=sources,
                    invalidated_at=None if prev.is_current or reassert else prev.invalidated_at,
                    invalidated_by=None if prev.is_current or reassert else prev.invalidated_by,
                    invalidated_known_at=None if prev.is_current or reassert else prev.invalidated_known_at,
                    invalidated_reason=None if prev.is_current or reassert else prev.invalidated_reason,
                )
            edge = {**edge, "props": props}
        if tracker is not None and props["is_current"]:
            version = _relation_of(edge)
            found = tracker.admit(
                rid,
                rtype,
                rel.from_entity,
                rel.to_entity,
                tracker.rank(version),
                certified=version.certified_at is not None,
            )
            if warnings is not None:
                warnings.extend(found)
        if write:
            writes[(rid, props["revision"])] = props
        current[rid] = edge
        out.append((rid, props["revision"], None if write else _relation_of(edge)))
    ended, found = tracker.settle() if tracker is not None else ({}, [])
    if warnings is not None:
        warnings.extend(found)
    for old, (by, at) in ended.items():
        gone = _retired(current.get(old) or existing[old], by, at, created_at)
        key = (old, gone["props"]["revision"])
        (writes if key in writes else retires)[key] = gone["props"]
        current[old] = gone

    rows = [
        (current[rid]["type"], current[rid]["from_id"], current[rid]["to_id"], props)
        for (rid, _), props in {**retires, **writes}.items()
    ]
    rows.sort(key=lambda row: bool(row[3]["is_current"]))
    await _precheck_edges(runner, ns, L_ENTITY, L_ENTITY, rows)
    if not dry_run:
        await schedule(runner, ns, [{"event_time": to_iso(default_event_time)}, *(props for *_, props in rows)])
        records = await _write_hand(runner, ns, records, created_at, evidence_first)
        if rows:
            await runner.create_edges(ns, L_ENTITY, L_ENTITY, rows)
        await _write_evidence(runner, ns, records, created_at)
    if not dry_run and contradiction == "supersede" and moved:
        await resettle_endpoints(runner, ns, [current[rid] for rid in moved], caps, created_at)
        stored = {
            rid: await _newest_edge(runner, ns, rid, _is_relation_type) for rid in _dedup_list(r for r, _, _ in out)
        }
        return [_relation_of(stored[rid]) for rid, *_ in inputs]
    if first:
        return []
    final = {**writes, **retires}
    result = {}
    for rid, revision, unwritten in out:
        props = final.get((rid, revision))
        if props is not None:
            result[rid] = _relation_of({**current[rid], "props": props})
        elif unwritten is not None:
            result[rid] = unwritten
    return [result[rid] for rid, *_ in inputs]


async def create_relation(
    runner: GraphPrimitives,
    ns: str,
    *,
    from_entity: str,
    type: str,
    to_entity: str,
    id: str | None,
    properties: dict[str, Any] | None,
    event_time: datetime | None,
    evidence: list[Evidence],
    schema_check: SchemaCheck | None = None,
    contradiction: str = "off",
    caps: Mapping[str, RelationCap] | None = None,
    warnings: list[InsertWarning] | None = None,
    dry_run: bool = False,
    placeholders: bool = False,
) -> Relation:
    """Create one relation version, failing if the id already exists unless a contradiction invalidated it.

    Creating an invalidated relation again reasserts it as a new current revision with exactly the given properties,
    nothing carried over from the retired one, and adds a "relation_reasserted" warning. Without event_time the
    effective time is the creation time. Every relation it supersedes is retired before the new version is written, so
    a write cut off between them never leaves more than max_count current; in supersede mode one older than the
    current relations it conflicts with is written already invalidated. A
    reassertion in supersede mode then settles its max_count endpoints again (see resettle_endpoints), as an insert
    that moves the relation does.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param from_entity (str): source entity id.
    @param type (str): relation type.
    @param to_entity (str): destination entity id.
    @param id (str | None): explicit id, else derived.
    @param properties (dict[str, Any] | None): relation properties.
    @param event_time (datetime | None): valid time.
    @param evidence (list[Evidence]): evidence.
    @param schema_check (SchemaCheck | None): checks the relation against the schema before the write.
    @param contradiction (str): "off", "warn", "supersede", or "strict" (raise), applied where caps set a max_count.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits by relation type.
    @param warnings (list[InsertWarning] | None): receives the contradiction warnings.
    @param dry_run (bool): compute the relation version without writing it.
    @param placeholders (bool): store a placeholder for an endpoint the graph does not hold, instead of failing.
    @return (Relation): the created relation.
    """
    _require_text("relation from_entity", from_entity)
    _require_text("relation type", type)
    _require_text("relation to_entity", to_entity)
    _require_bool("placeholders", placeholders)
    from_entity, to_entity = _ids._canonical_id(from_entity), _ids._canonical_id(to_entity)
    if placeholders:
        for eid in (from_entity, to_entity):
            placeholder_identity(eid)
    properties = _merge_props(None, _require_json_mapping("properties", properties))
    event_time = parse_time(event_time, "event_time")
    rtype = _ids.normalize_rel_type(type)
    _validate_own_id("relation", id)
    rid = id or _ids.relation_id(from_entity, rtype, to_entity)
    if schema_check is not None:
        subject = RelationInput(id=id, from_entity=from_entity, type=rtype, to_entity=to_entity, properties=properties)
        await schema_check(runner, Extraction(relations=[subject]))
    for eid in _relation_lock_ids(caps, [(rtype, from_entity, to_entity)]):
        await runner.lock_node(ns, L_ENTITY, eid)
    newest = await _newest_edge(runner, ns, rid, _is_relation_type)
    prior = None if newest is None else _relation_of(newest)
    if prior is not None:
        if prior.is_current or prior.invalidated_at is None:
            raise ConflictError("Relation", rid)
        _require_same_ends(rid, (prior.from_entity, prior.type, prior.to_entity), (from_entity, rtype, to_entity))
    records, counts = await _plan_evidence(
        runner,
        ns,
        [(rid, ev) for ev in evidence or [HAND]],
        new_targets=set() if prior else {rid},
        held={rid: prior.source_count} if prior else None,
        values=None if evidence else [stated_values(properties)],
        stored_props={rid: newest["props"]} if newest else None,
    )
    created_at = now()
    props = encode_relation_props(
        ns=ns,
        id=rid,
        revision=prior.revision + 1 if prior else 1,
        properties=properties,
        event_time=event_time,
        created_at=created_at,
        is_current=True,
        source_count=counts.get(rid, 0) if prior is None else await _relation_source_count(runner, ns, prior, counts),
    )
    tracker, existing = await _contradiction_check(runner, ns, contradiction, caps, [(rtype, from_entity, to_entity)])
    retires = []
    if tracker is not None:
        edge = {"props": props, "from_id": from_entity, "to_id": to_entity, "type": rtype}
        found = tracker.admit(rid, rtype, from_entity, to_entity, tracker.rank(_relation_of(edge)))
        ended, settled = tracker.settle()
        if warnings is not None:
            warnings.extend([*found, *settled])
        retires = [_retired(existing[old], by, at, created_at) for old, (by, at) in ended.items() if old != rid]
        if rid in ended:
            props = _retired(edge, *ended[rid], created_at)["props"]
    retired = [(e["type"], e["from_id"], e["to_id"], e["props"]) for e in retires]
    await _precheck_edges(runner, ns, L_ENTITY, L_ENTITY, [(rtype, from_entity, to_entity, props), *retired])
    if dry_run:
        return _relation_of({"type": rtype, "from_id": from_entity, "to_id": to_entity, "props": props})
    if placeholders:
        held = await upsert_placeholders(runner, ns, [from_entity, to_entity], created_at)
        if warnings is not None:
            warnings.extend(map(placeholder_warning, held))
    records = await _write_hand(runner, ns, records, created_at)
    if retired:
        await _require_endpoints(runner, ns, from_entity, to_entity, _ENDPOINT_HINT)
        await schedule(runner, ns, [props for *_, props in retired])
        await runner.create_edges(ns, L_ENTITY, L_ENTITY, retired)
    rel = await _write_relation_version(runner, ns, from_entity, rtype, to_entity, props)
    await _write_evidence(runner, ns, records, created_at)
    if prior is not None and warnings is not None:
        warnings.append(
            InsertWarning(
                code="relation_reasserted",
                message=f"{invalidated_note(prior)} (revision {prior.revision}); reasserted as revision "
                f"{rel.revision} with exactly the given properties",
            )
        )
    if prior is not None and contradiction == "supersede":
        edge = {"type": rtype, "from_id": from_entity, "to_id": to_entity, "props": props}
        await resettle_endpoints(runner, ns, [edge], caps, created_at)
        rel = _relation_of(await _newest_edge(runner, ns, rid, _is_relation_type))
    return rel


async def update_relation(
    runner: GraphPrimitives,
    ns: str,
    rid: str,
    *,
    set_properties: dict[str, Any] | None,
    remove_properties: list[str],
    event_time: datetime | None,
    evidence: list[Evidence] | None,
    schema_check: SchemaCheck | None = None,
    contradiction: str = "off",
    caps: Mapping[str, RelationCap] | None = None,
    values: list[dict[str, Any]] | None = None,
) -> Relation:
    """Create a new version of a relation, settling its max_count endpoints again under supersede.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rid (str): relation id.
    @param set_properties (dict[str, Any] | None): properties to set.
    @param remove_properties (list[str]): property keys to drop.
    @param event_time (datetime | None): new valid time.
    @param evidence (list[Evidence] | None): evidence to merge.
    @param schema_check (SchemaCheck | None): checks the resulting relation against the schema before the write.
    @param contradiction (str): the endpoint contradiction mode, as update_relations takes it.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @param values (list[dict[str, Any]] | None): what each evidence record stated, when the change folds in another
        relation rather than being written by hand.
    @return (Relation): the new version, current unless supersede retired it.
    """
    change = {
        "set_properties": set_properties,
        "remove_properties": remove_properties,
        "event_time": event_time,
        "evidence": evidence,
        "values": values,
    }
    updated = await update_relations(
        runner, ns, [(rid, change)], schema_check=schema_check, contradiction=contradiction, caps=caps
    )
    return updated[0]


async def update_relations(
    runner: GraphPrimitives,
    ns: str,
    updates: list[tuple[str, Mapping[str, Any]]],
    *,
    schema_check: SchemaCheck | None = None,
    contradiction: str = "off",
    caps: Mapping[str, RelationCap] | None = None,
    known: datetime | None = None,
) -> list[Relation]:
    """Create a new version of many relations, settling their max_count endpoints again under supersede.

    The mark belongs to the version: a later revision starts uncertified, with a certified_dropped warning on it, and
    the superseded version keeps its open certification, ended at the update in the same write that retires it. Every
    relation is read and every change checked before anything is written, and the retired and new versions go out
    together, a batch per statement.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param updates (list[tuple[str, Mapping[str, Any]]]): (relation id, change) pairs, each id at most once; a change
        holds set_properties, remove_properties, event_time, evidence, values, what each evidence record states, and
        valid_now, the properties and event time the version valid now gets when the current one takes effect later,
        or None for the same change.
    @param schema_check (SchemaCheck | None): checks the resulting relations against the schema before the write,
        given the stored versions too so only violations the updates introduce count.
    @param contradiction (str): "supersede" settles the endpoints again when event_time moves or the new revision of
        a certified relation, which starts uncertified, loses the exemption that kept it current; any other mode
        leaves them as they are, since an update adds no relation.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @param known (datetime | None): the timestamp of the write the updates are part of, or None for now.
    @return (list[Relation]): the new versions in the order given, each current unless supersede retired it, including
        when a later relation's settlement retired an earlier one; raises ValidationError for a relation a
        contradiction invalidated. A change without event_time to a relation whose current version takes effect later
        is written to the version valid now too, which is returned.
    """
    rids = [rid for rid, _ in updates]
    _require_distinct("relation", rids)
    changes = []
    for _, change in updates:
        set_properties = _require_json_mapping("set_properties", change.get("set_properties"))
        remove = change.get("remove_properties", ())
        _require_list("remove_properties", remove)
        clear = change.get("clear", ())
        _require_list("clear", clear)
        remove = [*remove, *clear]
        evidence = change.get("evidence")
        given = {
            "set_properties": set_properties,
            "remove_properties": remove or None,
            "event_time": change.get("event_time"),
            "evidence": evidence,
        }
        require_changes({k: v for k, v in given.items() if v is not None})
        changes.append((set_properties, remove, parse_time(change.get("event_time"), "event_time"), evidence))

    async def current_props() -> dict[str, dict]:
        return {rid: edge["props"] for rid, edge in (await _relation_states(runner, ns, rids)).items()}

    async def plan() -> tuple[list[tuple[str, dict]], dict[str, int]]:
        cited = [(rid, ev) for rid, (*_, evidence) in zip(rids, changes, strict=True) for ev in evidence or []]
        values = [v for _, c in updates for v in c.get("values") or [{}] * len(c.get("evidence") or ())]
        moving = any(c.get("values") for _, c in updates)
        return await _plan_evidence(
            runner, ns, cited, new_targets=set(), stored_props=current_props, values=values, moving=moving
        )

    stored, planned = await _lock_current_relations(runner, ns, rids, plan)
    currents = {rid: _relation_of(edge) for rid, edge in stored.items()}
    merged = [
        _merge_props(currents[rid].properties, set_properties, remove)
        for rid, (set_properties, remove, _, _) in zip(rids, changes, strict=True)
    ]
    if schema_check is not None:
        subjects = [
            RelationInput(id=rid, from_entity=c.from_entity, type=c.type, to_entity=c.to_entity, properties=props)
            for rid, props in zip(rids, merged, strict=True)
            for c in (currents[rid],)
        ]
        before = [s.model_copy(update={"properties": currents[s.id].properties}) for s in subjects]
        await schema_check(runner, Extraction(relations=subjects), Extraction(relations=before))
    created_at = known or now()
    records, counts = await planned()
    records = await _write_hand(runner, ns, records, created_at)
    rows: list[tuple[str, str, str, dict]] = []
    written: list[tuple[Relation, dict, datetime | None]] = []
    results: dict[str, Relation] = {}
    dropped: list[str] = []
    shown: dict[str, tuple[str, str, str, dict]] = {}
    for (rid, change), props, (set_properties, remove, when, _) in zip(updates, merged, changes, strict=True):
        current = currents[rid]
        new_event_time = when if when is not None else current.event_time
        sources = counts.get(rid, current.source_count)
        ends = (current.type, current.from_entity, current.to_entity)
        now_edge = None if when is not None else await _valid_now(runner, ns, current)
        if now_edge is not None:
            was = _relation_of(now_edge)
            now_props, now_time = change.get("valid_now") or (
                _merge_props(was.properties, set_properties, remove),
                was.event_time,
            )
            shown[rid] = (
                *ends,
                encode_relation_props(
                    ns=ns,
                    id=rid,
                    revision=current.revision + 1,
                    properties=now_props,
                    event_time=now_time,
                    created_at=created_at,
                    is_current=False,
                    source_count=sources,
                ),
            )
        if (
            current.is_current
            and rid not in shown
            and _json_equal(props, current.properties)
            and to_iso(new_event_time) == to_iso(current.event_time)
        ):
            if sources != current.source_count:
                await runner.update_current_edge(ns, rid, {"source_count": sources})
                current.source_count = sources
            results[rid] = current
            continue
        version = encode_relation_props(
            ns=ns,
            id=rid,
            revision=current.revision + (2 if rid in shown else 1),
            properties=props,
            event_time=new_event_time,
            created_at=created_at,
            is_current=current.invalidated_at is None,
            source_count=sources,
            invalidated_at=current.invalidated_at,
            invalidated_by=current.invalidated_by,
            invalidated_known_at=current.invalidated_known_at,
            invalidated_reason=current.invalidated_reason,
        )
        if current.is_current:
            rows.append((*ends, {**stored[rid]["props"], **_certifications(current, created_at), "is_current": False}))
            if current.certified_at is not None:
                dropped.append(rid)
        if rid in shown:
            rows.append(shown[rid])
        rows.append((*ends, version))
        written.append((current, version, new_event_time))
    if rows:
        present = await _nodes_by_id(runner, ns, L_ENTITY, _dedup_list(e for _, f, t, _ in rows for e in (f, t)))
        for _, from_id, to_id, _ in rows:
            if from_id not in present or to_id not in present:
                await _raise_missing_endpoints(runner, ns, from_id, to_id)
        await _precheck_edges(runner, ns, L_ENTITY, L_ENTITY, rows)
        await schedule(runner, ns, [props for *_, props in rows])
        for batch in _batches(rows):
            await runner.create_edges(ns, L_ENTITY, L_ENTITY, batch)
    await _write_evidence(runner, ns, records, created_at)
    edits = {
        rid: {"properties": props, "remove_properties": gone}
        for (rid, change), (props, gone, *_) in zip(updates, changes, strict=True)
        if (props or gone) and change.get("values") is None
    }
    await edit_hand(runner, ns, edits)
    settled = False
    for current, version, new_event_time in written:
        rel = decode_relation(version, from_entity=current.from_entity, to_entity=current.to_entity, type=current.type)
        moved = to_iso(new_event_time) != to_iso(current.event_time)
        lost_certification = (
            current.certified_at is not None
            if current.is_current
            else any(c.until is not None for c in current.certifications[-1:])
        )
        if contradiction == "supersede" and (moved or lost_certification):
            if lost_certification:
                await _settle_uncertified(runner, ns, rel, caps, created_at)
            if moved:
                edge = {"type": rel.type, "from_id": rel.from_entity, "to_id": rel.to_entity, "props": version}
                await resettle_endpoints(runner, ns, [edge], caps, created_at)
            settled = True
        results[rel.id] = rel
    if settled:
        newest = await _reads(runner, *(partial(_newest_relation, runner, ns, rid) for rid in rids))
        results.update(zip(rids, newest, strict=True))
    for rid, (rtype, from_id, to_id, props) in shown.items():
        results[rid] = decode_relation(props, from_entity=from_id, to_entity=to_id, type=rtype)
    for rid in dropped:
        results[rid].warnings.append(_certified_dropped(rid))
    return [results[rid] for rid in rids]


async def _lock_current_relations(
    runner: GraphPrimitives, ns: str, rids: list[str], later: Callable[[], Awaitable[Any]]
) -> tuple[dict[str, dict], Callable[[], Awaitable[Any]]]:
    """Return the current version of many relations, read again under their locks, as _lock_current does for one.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rids (list[str]): relation ids, each at most once.
    @param later (Callable[[], Awaitable[Any]]): an independent read the caller needs after the lock, started with
        the read the result comes from (see _read_alongside).
    @return (tuple[dict[str, dict], Callable[[], Awaitable[Any]]]): each relation's current edge row, or its newest
        one when an interrupted update left none, and the later read to await; raises NotFoundError,
        ValidationError, or TransientError as _lock_current does.
    """
    claims = {rid: _take_claim(runner, ns, rid) for rid in rids}
    read = partial(_relation_states, runner, ns, rids)
    refresh = getattr(runner, "lock_refreshes_reads", True) is not False
    if refresh:
        before = await read()
    else:
        before, later = await _read_alongside(runner, read, later)
    for node in sorted({edge["from_id"] for edge in before.values()}):
        await runner.lock_node(ns, L_ENTITY, node)
    if not refresh:
        for rid in rids:
            if before[rid]["props"]["is_current"]:
                _found_current(claims[rid])
            else:
                _require_unshared(claims[rid], rid, "relation")
        return before, later
    after, later = await _read_alongside(runner, read, later)
    for rid in rids:
        if after[rid]["props"]["is_current"]:
            _found_current(claims[rid])
        elif before[rid]["props"]["is_current"]:
            raise TransientError(f"relation {rid!r} was changed concurrently; retry")
        else:
            _require_unshared(claims[rid], rid, "relation")
    return after, later


async def _relation_states(runner: GraphPrimitives, ns: str, rids: list[str]) -> dict[str, dict]:
    """Read the current version of many relations, or the newest unretired one of a relation with no current version.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rids (list[str]): relation ids.
    @return (dict[str, dict]): the edge row by id; raises NotFoundError or ValidationError as _newest_unretired does.
    """
    versions = await _relation_versions(runner, ns, rids)
    found: dict[str, dict] = {}
    for rid in rids:
        edges = versions.get(rid, [])
        current = next((edge for edge in edges if edge["props"]["is_current"]), None)
        found[rid] = current or _unretired(max(edges, key=_revision, default=None), ns, rid, "relation")
    return found


async def _settle_uncertified(
    runner: GraphPrimitives,
    ns: str,
    rel: Relation,
    caps: Mapping[str, RelationCap] | None,
    at: datetime,
    mode: str = "supersede",
) -> list[InsertWarning]:
    """Settle the max_count endpoints of a relation whose new revision dropped the certification that kept it current.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rel (Relation): the new, uncertified revision, already written.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @param at (datetime): the write's timestamp, stamped on each retirement.
    @param mode (str): the endpoint contradiction mode.
    @return (list[InsertWarning]): endpoint warnings.
    """
    tracker, found = await _contradiction_check(runner, ns, mode, caps, [(rel.type, rel.from_entity, rel.to_entity)])
    if tracker is None:
        return []
    warnings = tracker.admit(rel.id, rel.type, rel.from_entity, rel.to_entity, tracker.rank(rel), recheck=True)
    ended, found_warnings = tracker.settle()
    await retire_relations(runner, ns, [(found[old], by, when) for old, (by, when) in ended.items()], at)

    return warnings + found_warnings


async def list_relations(
    runner: GraphPrimitives,
    ns: str,
    *,
    from_entity: str | None,
    type: str | None,
    to_entity: str | None,
    skip: int,
    limit: int,
    from_in: list[str] | None = None,
    to_in: list[str] | None = None,
    include_invalidated: bool = False,
    after: str | None = None,
    at: AsOf | None = None,
    aliases: Collection[str] = (),
) -> list[Relation]:
    """List current relations, optionally filtered by endpoints and type.

    With include_invalidated, the newest version of each relation a contradiction invalidated is listed too, in
    id order with the current ones; this reads every version of the relations up to the end of the page, as at does.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param from_entity (str | None): source filter.
    @param type (str | None): type filter.
    @param to_entity (str | None): destination filter.
    @param skip (int): rows to skip.
    @param limit (int): maximum rows.
    @param from_in (list[str] | None): keep only relations whose source is in this list.
    @param to_in (list[str] | None): keep only relations whose destination is in this list.
    @param include_invalidated (bool): also list invalidated relations.
    @param after (str | None): list only relations whose id sorts after this one, for keyset paging.
    @param at (AsOf | None): list the versions valid at this time (see read_at) instead of the current ones.
    @param aliases (Collection[str]): other stored relation types the type filter also matches.
    @return (list[Relation]): the current relations, and the invalidated ones when asked.
    """
    _require_optional_text("from_entity filter", from_entity)
    _require_optional_text("type filter", type)
    _require_optional_text("to_entity filter", to_entity)
    from_entity, to_entity = _ids._canonical_id(from_entity), _ids._canonical_id(to_entity)
    for name, ids in (("from_in filter", from_in), ("to_in filter", to_in)):
        if ids is not None:
            _require_list(name, ids)
    rtype = None if type is None else _ids.normalize_rel_type(type)
    types = set() if rtype is None else {rtype, *map(_ids.normalize_rel_type, aliases)}
    read = partial(
        runner.match_edges,
        ns,
        from_label=L_ENTITY,
        to_label=L_ENTITY,
        from_id=from_entity,
        to_id=to_entity,
        from_in=from_in,
        to_in=to_in,
        current_only=not include_invalidated and explicit(at) is None,
    )
    reads = [partial(read, type=t) for t in sorted(types)] or [partial(read, type=None)]

    async def fetch(*, skip: int, limit: int, id_gt: str | None = after) -> list[dict]:
        """Read one page of the matching edges, merging the read of each matched type in id order.

        @param skip (int): rows to skip.
        @param limit (int): maximum rows.
        @param id_gt (str | None): read only edges whose id sorts after this one.
        @return (list[dict]): the edges.
        """
        if len(reads) == 1:
            return await reads[0](skip=skip, limit=limit, id_gt=id_gt)
        rows: list[dict] = []
        for each in reads:
            wanted = len(rows) + skip + limit
            async for page in _pages(partial(each, id_gt=id_gt), min(skip + limit, _BATCH)):
                rows += page
                if len(rows) >= wanted:
                    break
        return sorted(rows, key=lambda e: e["props"]["id"])[skip : skip + limit]

    if at is not None and at.scheduled is not None and not include_invalidated:

        def keep(r: Relation) -> bool:
            """Tell whether a scheduled relation matches the filters of this read.

            @param r (Relation): the scheduled version.
            @return (bool): True when it belongs on the page.
            """
            ends = (from_entity, r.from_entity), (to_entity, r.to_entity)
            return (
                all(want is None or want == got for want, got in ends)
                and (not types or r.type in types)
                and ((from_in is None or r.from_entity in from_in) and (to_in is None or r.to_entity in to_in))
            )

        return await _scheduled_page(fetch, _relation_of, at, Relation, keep, skip=skip, limit=limit, after=after)
    if at is None and not include_invalidated:
        return [_relation_of(r) for r in await fetch(skip=skip, limit=limit)]
    found: list[Relation] = []
    async for edges in _whole_ids(fetch, after, skip + limit, _MAX_PAGE if len(reads) == 1 else _BATCH):
        if at is not None:
            found += _pick_as_of(edges, _relation_of, at, include_invalidated)
        else:
            newest: dict[str, dict] = {}
            for edge in edges:
                _keep_newest(newest, edge)
            rows = [e for e in newest.values() if e["props"]["is_current"] or e["props"].get("invalidated_at")]
            found += map(_relation_of, rows)
        if len(found) >= skip + limit:
            break
    return await with_known_sources(runner, ns, found[skip : skip + limit], at.known if at is not None else None)


async def _whole_ids(
    fetch: Callable[..., Awaitable[list[dict]]], after: str | None, wanted: int, top: int
) -> AsyncIterator[list[dict]]:
    """Yield the edges of an id-ordered read in groups that hold every version of each id in them.

    The last id of a page may have more versions on the next one, so it is left to the next read.

    @param fetch (Callable[..., Awaitable[list[dict]]]): the edge read, given skip, limit, and id_gt.
    @param after (str | None): the id to start after, or None to start.
    @param wanted (int): how many ids the caller needs, which sets the size of the first read.
    @param top (int): the most rows to ask for at once, as later reads double in size.
    @return (AsyncIterator[list[dict]]): the groups, in id order.
    """
    size = min(wanted + 1, _BATCH)
    while True:
        rows = await fetch(skip=0, limit=size, id_gt=after)
        more = len(rows) >= min(size, _BATCH)
        while more and rows[0]["props"]["id"] == rows[-1]["props"]["id"]:
            rest = await fetch(skip=len(rows), limit=size, id_gt=after)
            rows += rest
            more = len(rest) >= min(size, _BATCH)
        if not more:
            yield rows
            return
        cut = rows[-1]["props"]["id"]
        rows = [row for row in rows if row["props"]["id"] != cut]
        yield rows
        after = rows[-1]["props"]["id"]
        size = min(size * 2, top)


async def list_certified(
    runner: GraphPrimitives,
    ns: str,
    *,
    certified: bool | None,
    skip: int,
    limit: int,
    after: str | None = None,
    include_invalidated: bool = False,
    at: AsOf | None = None,
    **filters: Any,
) -> list[Relation]:
    """List relations as list_relations does, keeping only the certified ones, or only the others.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param certified (bool | None): whether a listed version is certified, or None for both.
    @param skip (int): rows to skip.
    @param limit (int): maximum rows.
    @param after (str | None): list only relations whose id sorts after this one, for keyset paging.
    @param include_invalidated (bool): also list invalidated relations.
    @param at (AsOf | None): list the versions valid at this time instead of the current ones.
    @param filters (Any): the endpoint and type filters of list_relations.
    @return (list[Relation]): the relations, in id order.
    """
    read = partial(list_relations, runner, ns, include_invalidated=include_invalidated, at=at, **filters)
    if certified is None:
        return await read(skip=skip, limit=limit, after=after)
    kept: list[Relation] = []
    async for rows in _keyset(lambda last, size: read(skip=0, limit=size, after=last or after)):
        kept += [r for r in rows if (r.certified_at is not None) is certified]
        if len(kept) >= skip + limit:
            break
    return kept[skip : skip + limit]


class Window(NamedTuple):
    start: datetime | None
    end: datetime | None
    starts: bool = False


class AsOf(NamedTuple):
    valid: datetime
    known: datetime | None = None
    scheduled: Mapping[str, Any] | None = None
    window: Window | None = None


VALID_MODES = ("overlaps", "starts")


def explicit(at: AsOf | None) -> AsOf | None:
    """The as_of a caller asked for, or None for a default read (see read_at), which reads the stored current versions.

    @param at (AsOf | None): the time a read goes by.
    @return (AsOf | None): at when the caller gave it, else None.
    """
    return at if at is not None and at.scheduled is None else None


def with_scheduled(rows: list, at: AsOf | None, kind: type, keep: Callable[[Any], bool] | None = None) -> list:
    """Swap the scheduled versions of a default read (see read_at) into rows read from the current versions.

    @param rows (list): current relations or preferences, in id order.
    @param at (AsOf | None): the time the read goes by; rows come back unchanged unless it is a default read's.
    @param kind (type): Relation or Preference, the kind of the rows.
    @param keep (Callable[[Any], bool] | None): accepts a scheduled version that matches the read's filters, or None.
    @return (list): each row valid now, in id order.
    """
    if at is None or at.scheduled is None:
        return rows
    merged = {row.id: row for row in rows if row.id not in at.scheduled}
    merged.update((v.id, v) for v in at.scheduled.values() if isinstance(v, kind) and (keep is None or keep(v)))
    return [merged[oid] for oid in sorted(merged)]


async def _scheduled_page(
    fetch: Callable[..., Awaitable[list[dict]]],
    decode: Callable[[dict], Any],
    at: AsOf,
    kind: type,
    keep: Callable[[Any], bool],
    *,
    skip: int,
    limit: int,
    after: str | None,
) -> list:
    """Read one page of a default read from the current versions, with the scheduled ones swapped in (see read_at).

    It reads as many current rows as fill the page after dropping each scheduled id, and adds only the scheduled
    versions that sort within the rows read.

    @param fetch (Callable[..., Awaitable[list[dict]]]): the current-version edge read, given skip and limit.
    @param decode (Callable[[dict], Any]): turns an edge row into a Relation or Preference.
    @param at (AsOf): the default read's time, with its scheduled versions.
    @param kind (type): Relation or Preference.
    @param keep (Callable[[Any], bool]): accepts a scheduled version that matches the read's filters.
    @param skip (int): rows to skip.
    @param limit (int): maximum rows.
    @param after (str | None): the keyset id the page starts after, or None.
    @return (list): the page, in id order.
    """
    wanted = skip + limit + len(at.scheduled or ())
    rows = [decode(edge) for edge in await fetch(skip=0, limit=wanted)]
    last = rows[-1].id if len(rows) == wanted else None
    page = with_scheduled(
        rows,
        at,
        kind,
        lambda v: keep(v) and (after is None or v.id > after) and (last is None or v.id <= last),
    )
    return page[skip : skip + limit]


def require_not_future(name: str, at: datetime, action: str) -> None:
    """Reject a reference time more than one minute ahead of now, allowing for clock skew.

    @param name (str): the argument name for the error message.
    @param at (datetime): the timezone-aware reference time.
    @param action (str): what the operation does relative to the time, for the error message.
    @return (None): nothing; raises ValidationError otherwise.
    """
    if at > now() + _SKEW:
        raise ValidationError(f"{name} {json_iso(at)} is in the future; {action} a past or present time", field=name)


def parse_as_of(
    as_of: object,
    known_at: object,
    valid_from: object = None,
    valid_to: object = None,
    valid_mode: object = "overlaps",
    *,
    stored: bool = False,
) -> AsOf | None:
    """Parse as_of, known_at, and a valid_from to valid_to range, reading a naive time as UTC; known_at alone sets both.

    A range reads passages, decisions, and entities as as_of valid_to does, else as of known_at, else now.

    @param as_of (object): the valid time, as a datetime, ISO 8601 or relative text, or None.
    @param known_at (object): the time the graph knew it by, in the same forms.
    @param valid_from (object): the inclusive start of an event-time range, in the same forms, or None.
    @param valid_to (object): the exclusive end of the range, or None.
    @param valid_mode (object): "overlaps" (or None) to match versions valid at some time in the range, "starts" to
        match those that took effect in it.
    @param stored (bool): known_at is a stored write time, which may be ahead of this machine's clock.
    @return (AsOf | None): the times to read at, or None to read the current graph.
    """
    at = now()
    valid, known = parse_time(as_of, "as_of", at), parse_time(known_at, "known_at", at)
    start, end = parse_time(valid_from, "valid_from", at), parse_time(valid_to, "valid_to", at)
    if valid_mode is not None and (not isinstance(valid_mode, str) or valid_mode not in VALID_MODES):
        raise ValidationError(f"valid_mode must be overlaps or starts, got {valid_mode!r}", field="valid_mode")
    known = None if known is None else aware(known)
    if known is not None and not stored:
        require_not_future("known_at", known, "read what the graph knew at")
    if known and isinstance(known_at, str) and not is_relative_time(known_at) and known.microsecond % 1000 == 0:
        known += timedelta(microseconds=999)
    if start is None and end is None:
        if valid_mode == "starts":
            raise ValidationError("valid_mode starts needs valid_from or valid_to", field="valid_mode")
        if valid is None and known is None:
            return None
        return AsOf(known if valid is None else aware(valid), known)
    if valid is not None:
        raise ValidationError("pass as_of or a valid_from and valid_to range, not both", field="as_of")
    start, end = start and aware(start), end and aware(end)
    if start is not None and end is not None and start >= end:
        raise ValidationError("valid_from must be before valid_to", field="valid_to")
    return AsOf(end or known or at, known, window=Window(start, end, valid_mode == "starts"))


def _schedule_day(at: datetime) -> str:
    """The UTC day a time falls in, which sorts in time order.

    @param at (datetime): the time.
    @return (str): the day as dYYYYMMDD.
    """
    return aware(at).astimezone(timezone.utc).strftime("d%Y%m%d")


def _schedule_month(day: str) -> str:
    """The schedule node property counting the buckets of the month a day falls in.

    @param day (str): the dYYYYMMDD day.
    @return (str): the month as mYYYYMM.
    """
    return f"m{day[1:7]}"


def _schedule_counts(node: Mapping[str, Any]) -> dict[str, int]:
    """The bucket count of each month on a namespace's schedule node, passed or not.

    @param node (Mapping[str, Any]): the stored schedule node.
    @return (dict[str, int]): the counts by mYYYYMM month.
    """
    return {key: int(node[key]) for key in node if _SCHEDULE_MONTH.fullmatch(key) and node[key] is not None}


def _schedule_bucket(month: str, k: int) -> str:
    """The id of one of the nodes holding the ids recorded for a month once the schedule node is full.

    @param month (str): the mYYYYMM month.
    @param k (int): the bucket's place among the month's buckets, from 0.
    @return (str): the node id.
    """
    return f"{L_SCHEDULE}:{month}:{k}"


def _schedule_buckets(counts: Mapping[str, Any], months: Iterable[str]) -> list[str]:
    """The ids of every bucket of some months.

    @param counts (Mapping[str, Any]): each month's bucket count.
    @param months (Iterable[str]): the mYYYYMM months.
    @return (list[str]): the node ids, in month and bucket order.
    """
    return [_schedule_bucket(month, k) for month in months for k in range(int(counts[month]))]


async def schedule(runner: GraphPrimitives, ns: str, versions: Iterable[Mapping[str, Any]]) -> None:
    """Record each written version that takes effect or is retired later than now, by the UTC day it settles.

    The schedule node keeps each month with a day ahead and its count of buckets, and up to _SCHEDULE_BUCKET ids with
    their day. Further ids go to their month's last bucket with their day, a new one when that is full, so a write
    stores a bounded amount however many facts or days are scheduled, and the schedule node changes only when a month
    or one of its ids does. A month that has passed is cleared, written once as null, and its buckets are deleted.
    Default reads swap the recorded relations and preferences in (see read_at) until their day has passed.

    @param runner (GraphPrimitives): graph runner, inside the write's transaction.
    @param ns (str): namespace.
    @param versions (Iterable[Mapping[str, Any]]): the stored properties written; one without an id, as a decision's,
        records only its day.
    @return (None): nothing.
    """
    at = now()
    due: dict[str, str] = {}
    months: set[str] = set()
    for props in versions:
        times = (from_iso(props.get("event_time")), from_iso(props.get("invalidated_at")))
        if ahead := [aware(t) for t in times if t is not None and aware(t) > at]:
            day = _schedule_day(max(ahead))
            months.add(_schedule_month(day))
            if oid := props.get("id"):
                due[oid] = max(due.get(oid, day), day)
    if not months:
        return
    await runner.lock_node(ns, L_SCHEDULE, L_SCHEDULE)
    node = await runner.get_node(ns, L_SCHEDULE, L_SCHEDULE) or {}
    today = _schedule_day(at)
    month = _schedule_month(today)
    held = {oid: day for oid, day in _loads(node.get("ids"), {}).items() if day >= today}
    counts = _schedule_counts(node)
    gone = sorted(key for key in counts if key < month)
    live = {key: count for key, count in counts.items() if key >= month}
    index = (dict(live), dict(held))
    live.update({key: live.get(key, 0) for key in months})
    spill: dict[str, dict[str, str]] = {}
    for oid, day in sorted(due.items()):
        if oid in held or len(held) < _SCHEDULE_BUCKET:
            held[oid] = max(held.get(oid, day), day)
        else:
            spill.setdefault(_schedule_month(day), {})[oid] = day
    rows: dict[str, dict[str, str]] = {}
    for key, ids in sorted(spill.items()):
        count = live.get(key, 0)
        top = await runner.get_node(ns, L_SCHEDULE, _schedule_bucket(key, count - 1)) if count else None
        kept = _loads(top["ids"], {}) if top else {}
        for oid, day in ids.items():
            if kept.get(oid, "") >= day:
                continue
            if oid not in kept and (not count or len(kept) >= _SCHEDULE_BUCKET):
                kept, count = {}, count + 1
            kept[oid] = day
            rows[_schedule_bucket(key, count - 1)] = kept
        live[key] = count
    if gone or (live, held) != index:
        if buckets := _schedule_buckets(counts, gone):
            await runner.delete_nodes(ns, L_SCHEDULE, buckets)
        listed = {"id": L_SCHEDULE, **dict.fromkeys(gone), **dict(sorted(live.items()))}
        await runner.upsert_node(ns, L_SCHEDULE, L_SCHEDULE, {**listed, "ids": _dumps(dict(sorted(held.items())))})
    if rows:
        await runner.upsert_nodes(
            ns, L_SCHEDULE, [(bid, {"id": bid, "ids": _dumps(dict(sorted(ids.items())))}) for bid, ids in rows.items()]
        )


async def scheduled_versions(
    runner: GraphPrimitives, ns: str, at: datetime, relations: bool = True
) -> dict[str, list[Any]] | None:
    """Read every version of each relation and preference recorded on the namespace's schedule for a day not over.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param at (datetime): the time.
    @param relations (bool): False to read the preferences only.
    @return (dict[str, list[Any]] | None): the versions by id, or None once every scheduled month has passed.
    """
    node = await runner.get_node(ns, L_SCHEDULE, L_SCHEDULE) or {}
    today = _schedule_day(at)
    counts = _schedule_counts(node)
    if not (months := sorted(key for key in counts if key >= _schedule_month(today))):
        return None
    held = {oid for oid, day in _loads(node.get("ids"), {}).items() if day >= today}
    for bucket in (await _nodes_by_id(runner, ns, L_SCHEDULE, _schedule_buckets(counts, months))).values():
        held.update(oid for oid, day in _loads(bucket["ids"], {}).items() if day >= today)
    return await _fact_versions(
        runner, ns, sorted(oid for oid in held if relations or lower(oid.partition(":")[0]) != "relation")
    )


async def _fact_versions(runner: GraphPrimitives, ns: str, ids: list[str]) -> dict[str, list[Any]]:
    """Read every version of many relations and preferences.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param ids (list[str]): relation and preference ids.
    @return (dict[str, list[Any]]): the versions of each stored one by id.
    """
    rids = [oid for oid in ids if lower(oid.partition(":")[0]) == "relation"]
    found: dict[str, list[Any]] = {
        rid: [_relation_of(e) for e in edges] for rid, edges in (await _relation_versions(runner, ns, rids)).items()
    }
    prefs = await _relation_versions(runner, ns, [pid for pid in ids if pid not in found], "preference")
    return {**found, **{pid: [_preference_of(e) for e in edges] for pid, edges in prefs.items()}}


async def superseded_facts(runner: GraphPrimitives, ns: str, ids: list[str], as_of: AsOf | None) -> set[str]:
    """Keep the relations and preferences that were valid once and no longer are at a time.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param ids (list[str]): relation and preference ids.
    @param as_of (AsOf | None): the time to judge at, or None for now.
    @return (set[str]): the ids whose versions had begun by then with none valid then.
    """
    at = as_of or AsOf(now())
    return {
        oid
        for oid, versions in (await _fact_versions(runner, ns, ids)).items()
        if version_as_of(versions, at) is None
        and any(
            _known_by(v.created_at, at.known) and effective_time(_as_known(v, at.known)) <= at.valid for v in versions
        )
    }


async def _scheduled_held(
    runner: GraphPrimitives, ns: str, at: datetime, held: dict | None
) -> dict[str, list[Any]] | None:
    """Read the schedule's versions as scheduled_versions does, kept in held until the write token or the day changes.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param at (datetime): the time.
    @param held (dict | None): the graph's kept schedules by namespace, or None to read without keeping.
    @return (dict[str, list[Any]] | None): the versions by id, or None once every scheduled month has passed.
    """
    token = await write_generation(runner, ns) if held is not None else None
    if held is None or token is None:
        return await scheduled_versions(runner, ns, at)
    key = (token, _schedule_day(at))
    kept = held.get(ns)
    if kept is not None and kept[0] == key:
        return kept[1]
    found = await scheduled_versions(runner, ns, at)
    held[ns] = (key, found)
    return found


async def read_at(runner: GraphPrimitives, ns: str, as_of: AsOf | None = None, held: dict | None = None) -> AsOf | None:
    """The time a read goes by: as_of when given, now with the scheduled versions while one is ahead, else None.

    A default read while a recorded day is ahead reads the current versions and swaps in, for each recorded relation
    and preference, its version valid now (see with_scheduled), so it answers as as_of now does.
    The versions it returns are copies, so a caller editing a returned record cannot change the kept schedule.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param as_of (AsOf | None): the time the caller asked for, or None for the current graph.
    @param held (dict | None): the graph's kept schedules by namespace, reused while the write token holds, or None.
    @return (AsOf | None): the time to read at, or None to read the current versions.
    """
    if as_of is not None:
        return as_of
    at = now()
    found = await _scheduled_held(runner, ns, at, held)
    if found is None:
        return None
    valid = AsOf(at)
    picked = {oid: version_as_of(group, valid) for oid, group in found.items()}
    return AsOf(at, scheduled={oid: v if v is None else v.model_copy(deep=True) for oid, v in picked.items()})


def pending(version: Relation | Preference, at: datetime) -> bool:
    """Tell whether a version is scheduled to take effect, or be retired, after a time.

    @param version (Relation | Preference): the version.
    @param at (datetime): the time.
    @return (bool): True when its event time or its invalidation is still ahead of at.
    """
    return any(t is not None and aware(t) > at for t in (version.event_time, version.invalidated_at))


async def retire_moved(
    runner: GraphPrimitives,
    ns: str,
    retired: Iterable[Relation | Preference],
    moved: Mapping[str, str],
    known: datetime,
) -> None:
    """Retire the moved copy of each relation or preference as its original was, naming the moved one that retires it.

    @param runner (GraphPrimitives): graph runner, inside the write's transaction.
    @param ns (str): namespace.
    @param retired (Iterable[Relation | Preference]): the originals, each with its retirement still ahead.
    @param moved (Mapping[str, str]): each original id to the id its copy was written under; one left out was dropped.
    @param known (datetime): when the retirement is written.
    @return (None): nothing.
    """
    for old in (v for v in retired if v.id in moved):
        by = old.invalidated_by
        ended = {"invalidated_at": to_iso(old.invalidated_at), "invalidated_known_at": to_iso(known)}
        await schedule(runner, ns, [{"id": moved[old.id], **ended}])
        await runner.update_current_edge(
            ns, moved[old.id], {"is_current": False, "invalidated_by": moved.get(by, by) if by else by, **ended}
        )


def live_versions(edges: Iterable[dict], decode: Callable[[dict], Any], at: datetime) -> list[Any]:
    """Keep the newest version of each relation or preference that is current, or whose retirement is after a time.

    @param edges (Iterable[dict]): edge versions, of any revisions.
    @param decode (Callable[[dict], Any]): turns an edge row into a Relation or Preference.
    @param at (datetime): the time.
    @return (list[Any]): the kept versions.
    """
    newest: dict[str, dict] = {}
    for edge in edges:
        _keep_newest(newest, edge)
    versions = map(decode, newest.values())
    return [v for v in versions if v.is_current or (v.invalidated_at is not None and aware(v.invalidated_at) > at)]


def _known_by(stamp: datetime | None, known: datetime | None) -> bool:
    """Report whether something written at a time was in the graph by another time.

    @param stamp (datetime | None): when it was written; None counts as always.
    @param known (datetime | None): the time read on the knowledge axis, or None for everything stored.
    @return (bool): True when it was written by then.
    """
    return stamp is None or known is None or aware(stamp) <= known


def trace_as_of(trace: DecisionTrace, as_of: AsOf) -> DecisionTrace:
    """Show a decision with the status stored at a point in time, undoing the status changes written after it.

    @param trace (DecisionTrace): the decision as stored now.
    @param as_of (AsOf): the valid time, and the time the graph knew it by.
    @return (DecisionTrace): the decision with the status stored at the earlier of as_of.valid and as_of.known.
    """
    cutoff = as_of.valid if as_of.known is None else min(as_of.valid, as_of.known)
    kept = [c for c in trace.status_history if aware(c.at) <= cutoff]
    if len(kept) == len(trace.status_history):
        return trace
    return trace.model_copy(update={"status": trace.status_history[len(kept)].status, "status_history": kept})


def _as_known(version: _Version, known: datetime | None) -> _Version:
    """Show a version with the event time it had at a known time, undoing the corrections written after it.

    @param version (Relation | Preference): the version.
    @param known (datetime | None): the time read on the knowledge axis, or None for everything stored.
    @return (Relation | Preference): the version as the graph held it then.
    """
    corrections = getattr(version, "corrections", None) or []
    later = [c for c in corrections if not _known_by(c.at, known)]
    if not later:
        return version
    kept = [c for c in corrections if _known_by(c.at, known)]
    return version.model_copy(update={"event_time": later[0].event_time, "corrections": kept})


def _known_retirement(ordered: list[_Version], picked: _Version, known: datetime | None) -> _Version | None:
    """Find the first known retirement, including adjustments to a scheduled explicit end.

    @param ordered (list[Relation | Preference]): known versions in revision order.
    @param picked (Relation | Preference): the selected effective revision.
    @param known (datetime | None): the time read on the knowledge axis.
    @return (Relation | Preference | None): the applicable retirement revision.
    """
    retirement = None
    scheduled = False
    for version in ordered:
        if version.revision < picked.revision:
            continue
        ended = version.invalidated_at
        if retirement is not None and (
            not scheduled or effective_time(version) != effective_time(retirement) or ended is None
        ):
            break
        if ended is None or not _known_by(version.invalidated_known_at, known):
            continue
        if retirement is None:
            stamp = version.invalidated_known_at
            scheduled = version.invalidated_by is None and stamp is not None and ended > stamp
        retirement = version
    return retirement


def version_as_of(versions: Iterable[_Version], as_of: AsOf) -> _Version | None:
    """Pick the version of a relation or preference that was valid at a point in time.

    The picked version is the highest revision whose effective time is at or before as_of.valid, so a later write
    overrides earlier ones from its effective time on. It is valid unless the first invalidation recorded at or after
    its revision happened at or before as_of.valid, including adjustments to a scheduled explicit end.
    With as_of.known, only the versions and invalidations written by
    then count, and the picked version is shown as the graph held it then: an invalidation written later is cleared,
    its certification is the one in force then, and it is current when no newer revision and no invalidation was
    written by then.

    @param versions (Iterable[Relation | Preference]): every version of one relation or preference.
    @param as_of (AsOf): the valid time, and the time the graph knew it by.
    @return (Relation | Preference | None): the version valid at as_of, or None.
    """
    ordered = sorted(
        (_as_known(v, as_of.known) for v in versions if _known_by(v.created_at, as_of.known)),
        key=lambda v: v.revision,
    )
    picked = None
    for version in ordered:
        if effective_time(version) <= as_of.valid:
            picked = version
    if picked is None:
        return None
    retirement = _known_retirement(ordered, picked, as_of.known)
    if retirement is not None and retirement.invalidated_at is not None and retirement.invalidated_at <= as_of.valid:
        return None
    if as_of.known is None:
        return picked
    update: dict[str, Any] = {"is_current": picked.revision == ordered[-1].revision}
    if getattr(picked, "invalidated_at", None) is not None:
        if _known_by(picked.invalidated_known_at, as_of.known):
            update["is_current"] = False
        else:
            update.update(invalidated_at=None, invalidated_by=None, invalidated_known_at=None, invalidated_reason=None)
    certifications = getattr(picked, "certifications", None)
    if certifications is not None:
        seen = [
            c.model_copy(update={"until": c.until if c.until and c.until <= as_of.known else None})
            for c in certifications
            if _known_by(c.at, as_of.known)
        ]
        held = seen[-1] if seen and seen[-1].until is None else None
        update.update(
            certifications=seen, certified_at=held.at if held else None, certified_by=held.by if held else None
        )
    return picked.model_copy(update=update)


def _outranked(version: _Version, rivals: Iterable[Sequence[_Version]], at: AsOf) -> bool:
    """Report whether an opposite stance valid at the same time started after this one, or was written after it.

    @param version (Relation | Preference): the version valid at that time.
    @param rivals (Iterable[Sequence[Relation | Preference]]): every version of each stance that ever retired it.
    @param at (AsOf): the valid time, and the time the graph knew it by.
    @return (bool): True when the opposite stance holds instead.
    """
    held = (version_as_of(group, at) for group in rivals)
    rank = (effective_time(version), version.created_at)
    return any(rival is not None and (effective_time(rival), rival.created_at) > rank for rival in held)


def version_in(versions: Sequence[_Version], as_of: AsOf, rivals: Sequence[Sequence[_Version]] = ()) -> _Version | None:
    """Pick the last version valid at some time in as_of.window, or with window.starts the last that took effect in it.

    @param versions (Sequence[Relation | Preference]): every version of one relation or preference.
    @param as_of (AsOf): the range, and the time the graph knew it by.
    @param rivals (Sequence[Sequence[Relation | Preference]]): every version of each opposite stance that retired it;
        a time one of them holds instead does not count.
    @return (Relation | Preference | None): the matching version, or None.
    """
    start, end, starts = as_of.window or Window(None, None)
    known = [_as_known(v, as_of.known) for v in versions if _known_by(v.created_at, as_of.known)]
    changes = [effective_time(v) for v in known] + [v.invalidated_at for group in rivals for v in group]
    times = sorted({t for t in changes if t is not None and (start is None or t >= start) and (end is None or t < end)})
    found = None
    for t in times if starts or start is None else [start, *times]:
        at = AsOf(t, as_of.known)
        version = version_as_of(versions, at)
        if version is None or (starts and effective_time(version) != t) or _outranked(version, rivals, at):
            continue
        found = version
    return found


def _pick_as_of(edges: list[dict], decode: Callable[[dict], Any], as_of: AsOf, retired: bool = False) -> list[Any]:
    """Group edge versions by id in read order and keep the version of each valid at a point in time.

    @param edges (list[dict]): the edge versions.
    @param decode (Callable[[dict], Any]): turns an edge row into a Relation or Preference.
    @param as_of (AsOf): the valid time, and the time the graph knew it by.
    @param retired (bool): keep the newest version of one invalidated by then instead of leaving it out. With
        as_of.known, only a version written by then whose invalidation was also written by then counts, shown as the
        graph held it then.
    @return (list[Any]): the valid versions, one per id at most.
    """
    versions: dict[str, list[Any]] = {}
    for edge in edges:
        versions.setdefault(edge["props"]["id"], []).append(decode(edge))
    picked = []
    for group in versions.values():
        version = version_as_of(group, as_of) if as_of.window is None else version_in(group, as_of)
        if version is None and retired and as_of.window is None:
            version = _retired_as_of(group, as_of)
        if version is not None:
            picked.append(version)
    return picked


async def _stances_as_of(runner: GraphPrimitives, ns: str, edges: list[dict], as_of: AsOf) -> list[Preference]:
    """Pick the preferences valid at a point in time or in a range, leaving out the times an opposite stance holds.

    A later statement can move the start of a stance back past the end it gave the opposite one, which keeps that end.
    Of two opposite stances valid at one time, the one that started later holds.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param edges (list[dict]): every version of the preferences to pick from.
    @param as_of (AsOf): the valid time or range, and the time the graph knew it by.
    @return (list[Preference]): the preferences valid then, in read order.
    """
    versions: dict[str, list[Preference]] = {}
    for edge in edges:
        versions.setdefault(edge["props"]["id"], []).append(_preference_of(edge))
    picked = _pick_as_of(edges, _preference_of, as_of)
    retirers = {p.id: {v.invalidated_by for v in versions[p.id] if v.invalidated_by is not None} for p in picked}
    unread = sorted(set().union(*retirers.values()) - versions.keys())
    found = await _relation_versions(runner, ns, unread, "preference") if unread else {}
    held = versions | {pid: [_preference_of(edge) for edge in group] for pid, group in found.items()}
    kept = []
    for pref in picked:
        rivals = [held[rid] for rid in sorted(retirers[pref.id]) if rid in held]
        if as_of.window is not None and rivals:
            shown = version_in(versions[pref.id], as_of, rivals)
        else:
            shown = None if _outranked(pref, rivals, as_of) else pref
        if shown is not None:
            kept.append(shown)
    return kept


def _retired_as_of(versions: list[_Version], as_of: AsOf) -> _Version | None:
    """The effective version, or newest known if none started, with its first known retirement at or after it.

    @param versions (list[Relation | Preference]): every version of one relation or preference.
    @param as_of (AsOf): the valid time, and the time the graph knew it by.
    @return (Relation | Preference | None): the picked version with retirement metadata, if retired by as_of.
    """
    ordered = sorted(
        (_as_known(v, as_of.known) for v in versions if _known_by(v.created_at, as_of.known)),
        key=lambda v: v.revision,
    )
    if not ordered:
        return None
    picked = next((v for v in reversed(ordered) if effective_time(v) <= as_of.valid), ordered[-1])
    retirement = _known_retirement(ordered, picked, as_of.known)
    if retirement is None or retirement.invalidated_at is None or retirement.invalidated_at > as_of.valid:
        return None
    return picked.model_copy(
        update={
            "is_current": False,
            "invalidated_at": retirement.invalidated_at,
            "invalidated_by": retirement.invalidated_by,
            "invalidated_known_at": retirement.invalidated_known_at,
            "invalidated_reason": retirement.invalidated_reason,
        }
    )


async def relations_as_of(
    runner: GraphPrimitives,
    ns: str,
    as_of: AsOf,
    *,
    from_in: list[str] | None = None,
    to_in: list[str] | None = None,
    count_sources: bool = False,
) -> list[Relation]:
    """Read every version of the relations starting or ending at some entities, as each stood at a point in time.

    With as_of.known and count_sources, each relation's source_count counts only the sources whose evidence was
    written by then.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param as_of (AsOf): the valid time, and the time the graph knew it by.
    @param from_in (list[str] | None): keep relations whose source is in this list.
    @param to_in (list[str] | None): keep relations whose destination is in this list.
    @param count_sources (bool): recount source_count for as_of.known; left as stored otherwise.
    @return (list[Relation]): the relations valid at as_of, in id order.
    """
    if as_of.scheduled is not None:
        fetch = partial(list_relations, runner, ns, from_entity=None, type=None, to_entity=None)
        rows = await _paged(partial(fetch, from_in=from_in, to_in=to_in), page=_BATCH)
        return with_scheduled(
            rows,
            as_of,
            Relation,
            lambda r: (from_in is None or r.from_entity in from_in) and (to_in is None or r.to_entity in to_in),
        )
    fetch = partial(runner.match_edges, ns, from_label=L_ENTITY, to_label=L_ENTITY, from_in=from_in, to_in=to_in)
    edges = [e for e in await _paged(fetch) if _is_relation_type(e["type"])]
    picked = _pick_as_of(edges, _relation_of, as_of)
    return await with_known_sources(runner, ns, picked, as_of.known) if count_sources else picked


async def relation_types_ever(runner: GraphPrimitives, ns: str) -> set[str]:
    """Read the type of every relation version in the namespace, ended and scheduled ones included, decoding none.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @return (set[str]): the types.
    """
    fetch = partial(runner.match_edges, ns, from_label=L_ENTITY, to_label=L_ENTITY)
    return {e["type"] async for edges in _pages(fetch) for e in edges if _is_relation_type(e["type"])}


_Sourced = TypeVar("_Sourced", Entity, Relation)
_Ranked = TypeVar("_Ranked")
_LIVE_SLACK = 16
_LIVE_PAGE = 256


async def with_known_sources(
    runner: GraphPrimitives, ns: str, records: list[_Sourced], known: datetime | None
) -> list[_Sourced]:
    """Count distinct sources whose evidence was recorded by the knowledge cutoff from a version not replaced by then.

    @param runner (GraphPrimitives): graph reader.
    @param ns (str): namespace.
    @param records (list): entities or relations to recount.
    @param known (datetime | None): knowledge cutoff, or None to keep the stored counts.
    @return (list): records with the source counts visible at the cutoff.
    """
    if known is None or not records:
        return records
    rows = [
        row
        for row in await _nodes_where(runner, ns, L_EVIDENCE, "target_id", [r.id for r in records])
        if not is_hand(row) and _known_by(from_iso(row.get("created_at")), known)
    ]
    versions = await _evidence_versions(runner, ns, rows)
    sources: dict[str, set[str]] = {}
    for row in rows:
        if not _replaced_by(versions.get(row.get("source_version")), known):
            sources.setdefault(row["target_id"], set()).add(row["source_id"])
    return [r.model_copy(update={"source_count": len(sources.get(r.id, ()))}) for r in records]


def _replaced_by(version: dict | None, known: datetime) -> bool:
    """Report whether a source version stood replaced as the graph knew it at a cutoff.

    @param version (dict | None): the stored source version, or None for hand-added evidence.
    @param known (datetime): the knowledge cutoff.
    @return (bool): True when a replacement was written by then and not undone by then.
    """
    return version is not None and any(
        _known_by(from_iso(r["known_at"]), known) and not (r.get("until") and _known_by(from_iso(r["until"]), known))
        for r in _stored_json(version, "replacements_json", [], list)
    )


MOVE_MARKS = {"merge_to": ("merge", L_MERGE), "retype_to": ("retype", L_ENTITY)}


def move_marks(stored: Mapping[str, Any]) -> dict[str, str]:
    """The marks of a merge or retype of an entity that has not finished, to write with it again.

    @param stored (Mapping[str, Any]): the entity as stored.
    @return (dict[str, str]): merge_to or retype_to, the id the entity moves to, move_id, the attempt, and moved_in, the
        attempt that wrote the entity at its new id.
    """
    return {mark: stored[mark] for mark in (*MOVE_MARKS, "move_id", "moved_in") if stored.get(mark)}


def begin_move(stored: Mapping[str, Any], mark: str, target: str) -> dict[str, Any]:
    """Mark an entity with the move out of it that begins, or that a second run finishes.

    @param stored (Mapping[str, Any]): the entity as stored.
    @param mark (str): "merge_to" or "retype_to".
    @param target (str): the id it moves to.
    @return (dict[str, Any]): the entity to write; an unfinished run of the same move keeps its move_id.
    """
    same = stored.get(mark) == target and stored.get("move_id")
    return {**stored, **dict.fromkeys(MOVE_MARKS), mark: target, "move_id": same or secrets.token_hex(8)}


def property_history(
    stored: Mapping[str, Any] | None,
    properties: dict[str, Any] | None = None,
    at: datetime | None = None,
    by_hand: bool = False,
) -> dict[str, Any]:
    """The history_json field and manual mark to write with an entity, adding its stored properties when the write
    replaces them.

    @param stored (Mapping[str, Any] | None): the entity as stored, or None when it is new.
    @param properties (dict[str, Any] | None): the properties written, or None to carry the history unchanged.
    @param at (datetime | None): when the write happens, which ends the stored properties.
    @param by_hand (bool): no source states the properties written, so the entry they end names the changed ones.
    @return (dict[str, Any]): history_json with each earlier set of properties and when it ended, manual when
        entities.create made the entity, source_aliases_json as stored, and the marks of a move that has not finished,
        or nothing.
    """
    if stored is None:
        return {}
    history = _stored_json(stored, "history_json", [], list)
    old = _stored_json(stored, "properties_json", {}, dict)
    if properties is not None and at is not None and not _json_equal(old, properties):
        wrote = (
            sorted(k for k, v in properties.items() if k not in old or not _json_equal(old[k], v)) if by_hand else []
        )
        history.append({"properties": old, "until": to_iso(at), **({"by_hand": wrote} if wrote else {})})
    return {
        **({"history_json": _dumps(history)} if history else {}),
        **({"manual": True} if stored.get("manual") else {}),
        **({"source_aliases_json": stored["source_aliases_json"]} if stored.get("source_aliases_json") else {}),
        **move_marks(stored),
    }


def _hand_sets(history: Sequence[Mapping[str, Any]]) -> set[tuple[int, str]]:
    """The property values written by hand among the property sets an entity held.

    @param history (Sequence[Mapping[str, Any]]): the entity's decoded history_json.
    @return (set[tuple[int, str]]): the place of the set, counted from the oldest, and the property key of each.
    """
    return {(i, key) for i, h in enumerate(history, 1) for key in h.get("by_hand", ())}


async def require_finished(
    runner: GraphPrimitives, ns: str, stored: Mapping[str, dict], moves: Mapping[str, tuple[str, str]]
) -> None:
    """Refuse a move while another merge or retype out of one of its entities, or into one that leaves, is unfinished.

    A merge has moved nothing before its record is stored, nor a retype before its new entity is, and a reverted merge
    is over, so a mark left by any of those does not count. The record or entity must carry the move_id of the mark, so
    one that another call wrote does not count either.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param stored (Mapping[str, dict]): the stored rows of the entities the move takes part in, by id.
    @param moves (Mapping[str, tuple[str, str]]): each entity that leaves its id to the mark and target of its move.
    @return (None): nothing; raises ValidationError with code unfinished_move.
    """
    rows = list(stored.values())
    for mark in MOVE_MARKS:
        rows += await _nodes_where(runner, ns, L_ENTITY, mark, list(moves))
    for row in rows:
        for mark, (kind, label) in MOVE_MARKS.items():
            eid, target = row["id"], row.get(mark)
            if not target or moves.get(eid) == (mark, target):
                continue
            written = await runner.get_node(ns, label, _ids.entity_merge_id(target, eid) if kind == "merge" else target)
            attempt = None if written is None else written.get("move_id" if kind == "merge" else "moved_in")
            if written is not None and attempt == row.get("move_id") and not written.get("reverted_at"):
                raise ValidationError(
                    f"entity {eid!r} has an unfinished {kind} into {target!r}; "
                    f"run that {kind} again to finish it first",
                    code="unfinished_move",
                )


async def entities_as_of(runner: GraphPrimitives, ns: str, entities: list[Entity], as_of: AsOf) -> list[Entity]:
    """Give each entity the properties it held at as_of and the source count the graph knew by then.

    An edit takes effect when it is written, on both axes, so the properties shown are those stored at the earlier
    of as_of.valid and as_of.known.

    @param runner (GraphPrimitives): graph reader.
    @param ns (str): namespace.
    @param entities (list[Entity]): the entities as stored now.
    @param as_of (AsOf): the valid time, and the time the graph knew it by.
    @return (list[Entity]): the entities as they stood at as_of, in the order given.
    """
    if not entities:
        return entities
    stored = await _nodes_by_id(runner, ns, L_ENTITY, [e.id for e in entities])
    out = [entity_at(e, _stored_json(stored.get(e.id) or {}, "history_json", [], list), as_of) for e in entities]
    return await with_known_sources(runner, ns, out, as_of.known)


def entity_at(entity: Entity, history: list[dict[str, Any]], as_of: AsOf) -> Entity:
    """Give an entity the properties it held at as_of, from its stored property history.

    @param entity (Entity): the entity as stored now.
    @param history (list[dict[str, Any]]): its decoded history_json.
    @param as_of (AsOf): the valid time, and the time the graph knew it by.
    @return (Entity): the entity with the properties stored at the earlier of as_of.valid and as_of.known.
    """
    cutoff = as_of.valid if as_of.known is None else min(as_of.valid, as_of.known)
    held = next((h["properties"] for h in history if from_iso(h["until"]) > cutoff), None)
    return entity if held is None else entity.model_copy(update={"properties": held})


async def preferences_as_of(runner: GraphPrimitives, ns: str, as_of: AsOf | None) -> list[Preference]:
    """Read every preference as it stood at a point in time, or the current ones.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param as_of (AsOf | None): the valid time, and the time the graph knew it by, or None for the current versions.
    @return (list[Preference]): the preferences valid at as_of, in id order.
    """
    asked = explicit(as_of)
    if asked is None:
        fetch = partial(list_preferences, runner, ns, subject_entity=None, key=None, stance=None)
        return with_scheduled(await _paged(fetch, page=_BATCH), as_of, Preference)
    fetch = partial(runner.match_edges, ns, from_label=L_PROFILE, to_label=None)
    edges = [e for e in await _paged(fetch) if _is_preference_type(e["type"])]
    return await _stances_as_of(runner, ns, edges, asked)


async def delete_relation(
    runner: GraphPrimitives, ns: str, rid: str, caps: Mapping[str, RelationCap] | None = None
) -> dict[str, Any]:
    """Delete a relation and all of its versions, then settle its max_count endpoints again (see resettle_endpoints).

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rid (str): relation id.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @return (dict[str, Any]): counts of what was removed and restored, and a warning per certified relation removed.
    """
    _ids._require_str("relation id", rid, "id")
    counts = await delete_relations(runner, ns, [rid], caps)
    if not counts["deleted_relation_versions"]:
        raise NotFoundError("Relation", rid, namespace=ns)
    return counts


def _certified_dropped(rid: str) -> InsertWarning:
    """Warn that a write changed a certified relation, so its new revision is not certified.

    @param rid (str): the relation id.
    @return (InsertWarning): the certified_dropped warning.
    """
    message = f"relation {rid} was certified, but this write changed it, so its new revision is not"
    return InsertWarning(code="certified_dropped", message=message)


def _certified_deleted(edges: Iterable[dict]) -> list[InsertWarning]:
    """Warn about each deleted relation whose current version was certified, in id order.

    @param edges (Iterable[dict]): the newest edge row of each deleted relation.
    @return (list[InsertWarning]): one certified_deleted warning per certified relation.
    """
    rids = sorted(e["props"]["id"] for e in edges if e["props"]["is_current"] and e["props"].get("certified_at"))
    return [
        InsertWarning(code="certified_deleted", message=f"relation {rid} was certified, but this delete removed it")
        for rid in rids
    ]


def _certifications(rel: Relation, at: datetime, by: str | None = None, note: str | None = None) -> dict:
    """Encode a relation version's certifications with the open one ended at a time, and a new one from then by someone.

    @param rel (Relation): the stored version.
    @param at (datetime): when the open certification ends, and the new one starts.
    @param by (str | None): who certifies the version from then on, or None to leave it uncertified.
    @param note (str | None): the reason stored with the new certification.
    @return (dict): the version's certified_at, certified_by, and certifications_json, or none when no certification
        is open and none starts.
    """
    if rel.certified_at is None and by is None:
        return {}
    history = [
        {"by": c.by, "at": to_iso(c.at), "until": to_iso(c.until or at), "note": c.note} for c in rel.certifications
    ]
    if by is not None:
        history.append({"by": by, "at": to_iso(at), "until": None, "note": note})
    return {
        "certified_at": None if by is None else to_iso(at),
        "certified_by": by,
        "certifications_json": _dumps(history),
    }


def _inserted_certifications(rel: RelationInput) -> dict:
    """Encode the certifications an inserted relation starts with; the last one is in force when it has no until.

    @param rel (RelationInput): the inserted relation.
    @return (dict): the version's certified_at, certified_by, and certifications_json, or none without certifications.
    """
    if not rel.certifications:
        return {}
    last = rel.certifications[-1]
    held = last.until is None
    history = [{"by": c.by, "at": to_iso(c.at), "until": to_iso(c.until), "note": c.note} for c in rel.certifications]
    return {
        "certified_at": to_iso(last.at) if held else None,
        "certified_by": last.by if held else None,
        "certifications_json": _dumps(history),
    }


async def _certifiable(runner: GraphPrimitives, ns: str, rid: str) -> dict | None:
    """Read the version a certification marks: the current one, else the newest while its retirement is ahead.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rid (str): relation id.
    @return (dict | None): the edge row, or None.
    """
    edge = await runner.get_current_edge(ns, rid)
    if edge is not None:
        return edge
    newest = await _newest_edge(runner, ns, rid, _is_relation_type)
    ended = None if newest is None else _relation_of(newest).invalidated_at
    return newest if ended is not None and ended > now() else None


async def _valid_now(runner: GraphPrimitives, ns: str, current: Relation | Preference) -> dict | None:
    """Read the version default reads show of a relation or preference whose stored current version takes effect later.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param current (Relation | Preference): the stored current version.
    @return (dict | None): the edge row of the version valid now, or None when that is the stored one or there is none.
    """
    at = now()
    if effective_time(current) <= at:
        return None
    relation = isinstance(current, Relation)
    edges = await _typed_edge_versions(runner, ns, current.id, _is_relation_type if relation else _is_preference_type)
    shown = version_as_of(map(_relation_of if relation else _preference_of, edges), AsOf(at))
    if shown is None or shown.revision == current.revision:
        return None
    return next(e for e in edges if _revision(e) == shown.revision)


async def certify_relation(
    runner: GraphPrimitives,
    ns: str,
    rid: str,
    by: str | None,
    at: datetime,
    mode: str = "off",
    caps: Mapping[str, RelationCap] | None = None,
    note: str | None = None,
) -> Relation:
    """Mark the current version of a relation as verified by someone, in place, or clear the mark when by is None.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rid (str): relation id.
    @param by (str | None): who verified it, or None to remove the certification.
    @param at (datetime): when it was certified.
    @param mode (str): the endpoint contradiction mode.
    @param caps (Mapping[str, RelationCap] | None): schema endpoint limits.
    @param note (str | None): the reason stored with the certification.
    @return (Relation): the stored version after certification and settlement, updated when the mark changed.
    """
    _ids._require_str("relation id", rid, "id")
    if by is not None and (not isinstance(by, str) or not by.strip()):
        raise ValidationError("by must be a non-empty string", field="by")
    if by is not None and _ids._has_surrogate(by):
        raise ValidationError("by cannot contain unpaired surrogate characters", field="by")
    if note is not None and (not isinstance(note, str) or not note.strip()):
        raise ValidationError("note must be a non-empty string", field="note")
    if note is not None and _has_control(note, lines=True):
        raise ValidationError("note cannot contain control or surrogate characters", field="note")
    edge = await _certifiable(runner, ns, rid)
    if edge is not None:
        for eid in _relation_lock_ids(caps, [(edge["type"], edge["from_id"], edge["to_id"])]):
            await runner.lock_node(ns, L_ENTITY, eid)
        edge = await _certifiable(runner, ns, rid)
    if edge is None or not _is_relation_type(edge["type"]):
        newest = await _newest_edge(runner, ns, rid, _is_relation_type)
        if newest is None:
            raise NotFoundError("Relation", rid, namespace=ns)
        raise ValidationError(
            f"{invalidated_note(_relation_of(newest))}; only a current relation can be certified",
            code="relation_invalidated",
        )
    shown = await _valid_now(runner, ns, _relation_of(edge))
    rows = []
    for row in filter(None, (edge, shown)):
        was = _relation_of(row)
        if was.certified_by != by or (note is not None and note != was.certifications[-1].note):
            row["props"] = {**row["props"], **_certifications(was, at, by, note)}
            rows.append((row["type"], row["from_id"], row["to_id"], row["props"]))
    if rows:
        await _precheck_edges(runner, ns, L_ENTITY, L_ENTITY, rows)
        await runner.create_edges(ns, L_ENTITY, L_ENTITY, rows)
    rel = _relation_of(shown or edge)
    if by is None and mode != "off" and caps:
        from .schema import log_schema_warnings

        warnings = await _settle_uncertified(runner, ns, rel, caps, at, mode)
        log_schema_warnings(warnings)
        rel = _relation_of(await _newest_edge(runner, ns, rid, _is_relation_type))
    if rows:
        rel.outcome = "updated"
    return rel


async def _revision_to_correct(
    runner: GraphPrimitives, ns: str, oid: str, kind: str, event_time: object, revision: int | None
) -> tuple[datetime, Any, dict, Any]:
    """Read, under its lock, the revision of a relation or preference that a correction rewrites.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param oid (str): the relation or preference id.
    @param kind (str): "relation" or "preference".
    @param event_time (object): when the revision really took effect.
    @param revision (int | None): the revision to correct, or None for the current one.
    @return (tuple[datetime, Any, dict, Any]): the new event time, the current version, and the target's edge row and
        version; raises ValidationError for a missing time, a retired record, an unknown revision, or a time at or
        after the next revision's start or the target's end.
    """
    when = parse_time(event_time, "event_time")
    if when is None:
        raise ValidationError(
            f"correcting {kind} {oid} needs event_time, the time the revision really took effect", field="event_time"
        )
    if revision is not None:
        _require_int("revision", revision)
    if kind == "relation":
        keep, get, lock_on = _is_relation_type, get_relation_current, lambda rel: (L_ENTITY, rel.from_entity)
    else:
        keep, get, lock_on = _is_preference_type, get_preference, lambda pref: (L_PROFILE, pref.profile_id)
    version_of = _relation_of if kind == "relation" else _preference_of
    try:
        current = await _lock_current(runner, ns, oid, kind, get, keep, lock_on)
    except ValidationError as exc:
        if exc.code != f"{kind}_invalidated":
            raise
        edge = await _newest_edge(runner, ns, oid, keep)
        if edge is None:
            raise
        newest = version_of(edge)
        by = newest.invalidated_by and await _newest_edge(runner, ns, newest.invalidated_by, keep)
        if not by:
            raise
        await runner.lock_node(ns, *lock_on(newest))
        if version_of(by).invalidated_by != oid and not (
            kind == "preference"
            and await _pending_preference_correction(runner, ns, cast(Preference, newest), when, revision)
        ):
            raise
        current = newest
    target = current.revision if revision is None else int(revision)
    edges = {_revision(e): e for e in await _typed_edge_versions(runner, ns, oid, keep)}
    if target not in edges:
        raise ValidationError(
            f"{kind} {oid} has no revision {target}; its revisions run from {min(edges)} to {max(edges)}",
            field="revision",
        )
    edge = edges[target]
    was = version_of(edge)
    if to_iso(was.event_time) != to_iso(when):
        limits = [(effective_time(version_of(e)), f"revision {r} starts") for r, e in edges.items() if r > target]
        limits += [(aware(was.invalidated_at), "it ends")] if was.invalidated_at else []
        limit, reason = min(limits, key=lambda x: x[0], default=(None, ""))
        if limit is not None and when >= limit:
            raise ValidationError(
                f"{kind} {oid} revision {target} cannot start at {to_iso(when)}; it must start before "
                f"{to_iso(limit)}, when {reason}",
                field="event_time",
            )
    return when, current, edge, was


async def _write_correction(
    runner: GraphPrimitives, ns: str, edge: dict, was: Relation | Preference, when: datetime, from_label: str
) -> datetime:
    """Rewrite a version's event time in place, keeping the old one in its corrections.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param edge (dict): the version's edge row, updated in place.
    @param was (Relation | Preference): the version before the correction.
    @param when (datetime): the new event time.
    @param from_label (str): the label of the edge's source node.
    @return (datetime): when the correction was written.
    """
    at = now()
    history = [{"event_time": to_iso(c.event_time), "at": to_iso(c.at)} for c in was.corrections]
    history.append({"event_time": to_iso(was.event_time), "at": to_iso(at)})
    edge["props"] = {**edge["props"], "event_time": to_iso(when), "corrections_json": _dumps(history)}
    row = (edge["type"], edge["from_id"], edge["to_id"], edge["props"])
    await _precheck_edges(runner, ns, from_label, L_ENTITY, [row])
    await schedule(runner, ns, [edge["props"]])
    await runner.create_edges(ns, from_label, L_ENTITY, [row])
    return at


async def correct_relation(
    runner: GraphPrimitives,
    ns: str,
    rid: str,
    event_time: object,
    revision: int | None = None,
    *,
    contradiction: str = "off",
    caps: Mapping[str, RelationCap] | None = None,
) -> CorrectedRelation:
    """Move when a revision of a relation took effect, in place, settling its max_count endpoints again under supersede.

    The old event time stays in the revision's corrections, so a read with known_at before the correction still sees
    it. Unlike update_relation, which adds a revision that takes effect later, the corrected revision no longer answers
    for the time between its old and new start, and the relations it retired are retired from the new start instead.
    The same time again settles without rewriting, which finishes a correction an auto-commit store left half written.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rid (str): relation id.
    @param event_time (object): when the revision really took effect.
    @param revision (int | None): the revision to correct, or None for the current one.
    @param contradiction (str): "supersede" settles the endpoints again; any other mode leaves them as they are.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @return (CorrectedRelation): the corrected revision as stored after settling, and the ids of the relations whose
        validity changed; raises ValidationError for a retired relation or an unknown revision.
    """
    when, current, edge, was = await _revision_to_correct(runner, ns, rid, "relation", event_time, revision)
    same = to_iso(was.event_time) == to_iso(when)
    ends = (edge["type"], edge["from_id"], edge["to_id"])
    settle = contradiction == "supersede" and bool(_cap_slots(caps or {}, *ends))
    if same and not settle:
        return CorrectedRelation(relation=was)

    async def validity() -> dict[str, tuple]:
        found = await _endpoint_edges(runner, ns, caps or {}, [ends]) if settle else {}
        return {k: (e["props"]["is_current"], e["props"].get("invalidated_at")) for k, e in found.items()}

    for eid in _relation_lock_ids(caps if settle else None, [ends]):
        await runner.lock_node(ns, L_ENTITY, eid)
    before = await validity()
    at = now() if same else await _write_correction(runner, ns, edge, was, when, L_ENTITY)
    if settle:
        await resettle_endpoints(runner, ns, [edge], caps, at)
    if same and settle:
        await _settle_uncertified(runner, ns, current, caps, at)
    after = await validity()
    changed = sorted(k for k in {**before, **after} if before.get(k) != after.get(k))
    fresh = next(
        e for e in await _typed_edge_versions(runner, ns, rid, _is_relation_type) if _revision(e) == was.revision
    )
    return CorrectedRelation(relation=_relation_of(fresh), changed=changed)


async def _end_hand(runner: GraphPrimitives, ns: str, rid: str, at: datetime) -> None:
    """Turn the record of a relation's hand write into the record of an ended one, before the relation is retired.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rid (str): relation id.
    @param at (datetime): the end.
    @return (None): nothing.
    """
    old, new = _hand_id(rid), _hand_id(rid, ENDED)
    rows = await _nodes_by_id(runner, ns, L_EVIDENCE, [old, new])
    if old not in rows:
        return
    was = rows.get(new, {})
    row = {**rows[old], "id": new, "source_version": ENDED.source_version, "ended_at": to_iso(at)}
    if was:
        row["via"] = _dedup_list([*evidence_via(was), *evidence_via(row)])
        row.update(_values_props(_add_values(evidence_values(was), evidence_values(row))))
    await runner.upsert_node(ns, L_EVIDENCE, new, row)
    await runner.delete_node(ns, L_EVIDENCE, old)


async def end_relation(
    runner: GraphPrimitives, ns: str, rid: str, at: object = None, evidence: list[Evidence] | None = None
) -> Relation:
    """Retire the current version of a relation at a time, with nothing replacing it, keeping its history.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rid (str): relation id.
    @param at (object): when the relation stopped being true, or None for now.
    @param evidence (list[Evidence] | None): evidence for the end, recorded on the relation as update records it.
    @return (Relation): the ended version; raises ValidationError for a retired relation or a time at or before its
        start.
    """
    known = now()
    when = parse_time(at, "at") or known
    current = await _lock_current(
        runner, ns, rid, "relation", get_relation_current, _is_relation_type, lambda rel: (L_ENTITY, rel.from_entity)
    )
    start = current.event_time or current.created_at
    if when <= start:
        raise ValidationError(
            f"relation {rid} took effect at {json_iso(start)}, so it can only end after that", field="at"
        )
    edge = cast(dict, await _newest_edge(runner, ns, rid, _is_relation_type))
    cited = [(rid, ev) for ev in evidence or []]
    records, counts = await _plan_evidence(runner, ns, cited, new_targets=set(), stored_props={rid: edge["props"]})
    if rid in counts:
        edge = {**edge, "props": {**edge["props"], "source_count": counts[rid]}}
    records = await _write_hand(runner, ns, records, known)
    await _end_hand(runner, ns, rid, when)
    retired_by, retired_at = current.invalidated_by, current.invalidated_at
    if retired_by is not None and not _by_source(retired_by) and retired_at is not None and retired_at < when:
        explicit = _retired(edge, None, when, known)
        bounded = _retired(explicit, retired_by, retired_at, known)
        rows = [(e["type"], e["from_id"], e["to_id"], e["props"]) for e in (explicit, bounded)]
        await _precheck_edges(runner, ns, L_ENTITY, L_ENTITY, rows)
        await schedule(runner, ns, [props for *_, props in rows])
        await runner.create_edges(ns, L_ENTITY, L_ENTITY, rows)
        ended = _relation_of(bounded)
    else:
        [ended] = await retire_relations(runner, ns, [(edge, None, when)], known)
    await _write_evidence(runner, ns, records, known)
    return ended


async def correct_preference(
    runner: GraphPrimitives, ns: str, pid: str, event_time: object, revision: int | None = None
) -> CorrectedPreference:
    """Move when a revision of a preference took effect, in place, settling again the opposite stance it retired.

    The old event time stays in the revision's corrections, as correct_relation keeps it. When any revision moves, the
    opposite stance this preference retired is retired from the new start of its stretch instead, or comes back as
    current, retiring this one, when it now took effect later. The same time again settles without rewriting, which
    finishes a correction an auto-commit store left half written.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param pid (str): preference id.
    @param event_time (object): when the revision really took effect.
    @param revision (int | None): the revision to correct, or None for the current one.
    @return (CorrectedPreference): the corrected revision as stored after settling, and the ids of the preferences
        whose validity changed; raises ValidationError for a retired preference or an unknown revision.
    """
    when, _, edge, was = await _revision_to_correct(runner, ns, pid, "preference", event_time, revision)
    same = to_iso(was.event_time) == to_iso(when)
    at = now() if same else await _write_correction(runner, ns, edge, was, when, L_PROFILE)
    groups = await _opposite_preference_versions(runner, ns, was)
    if not groups:
        return CorrectedPreference(preference=_preference_of(edge))
    versions = await _typed_edge_versions(runner, ns, pid, _is_preference_type)
    newest = max(versions, key=_revision)
    start = _run_start([_preference_of(e) for e in versions])
    rows = _preference_correction_rows(groups, newest, start, at)
    if not rows:
        return CorrectedPreference(preference=_preference_of(edge))
    changed = sorted({e["props"]["id"] for e in rows})
    written = [(e["type"], e["from_id"], e["to_id"], e["props"]) for e in rows]
    await _precheck_edges(runner, ns, L_PROFILE, L_ENTITY, written)
    await schedule(runner, ns, [props for *_, props in written])
    await runner.create_edges(ns, L_PROFILE, L_ENTITY, written)
    shown = next((e for e in rows if e["props"]["id"] == pid and _revision(e) == was.revision), edge)
    return CorrectedPreference(preference=_preference_of(shown), changed=changed)


async def _opposite_preference_versions(runner: GraphPrimitives, ns: str, pref: Preference) -> dict[str, list[dict]]:
    """Find versions of the opposite stance of the same subject, key and value, regardless of id.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param pref (Preference): the corrected preference.
    @return (dict[str, list[dict]]): opposite preference versions grouped by stored id.
    """
    opposite = next(s for s in _STANCES if s != pref.stance)
    fetch = partial(
        runner.match_edges,
        ns,
        from_label=L_PROFILE,
        to_label=L_ENTITY,
        type=preference_edge_type(opposite),
        from_id=pref.profile_id,
        to_id=pref.value_entity,
        equals={"subject_entity": pref.subject_entity, "key": pref.key},
    )
    groups: dict[str, list[dict]] = {}
    for rival_edge in await _paged(fetch):
        groups.setdefault(rival_edge["props"]["id"], []).append(rival_edge)
    return groups


async def _pending_preference_correction(
    runner: GraphPrimitives, ns: str, pref: Preference, when: datetime, revision: int | None
) -> bool:
    """Check whether the same correction still needs to settle an opposite preference after an interrupted write.

    @param runner (GraphPrimitives): graph runner, with the preference's profile locked.
    @param ns (str): namespace.
    @param pref (Preference): the newest, already retired preference.
    @param when (datetime): the requested event time.
    @param revision (int | None): the revision to correct or None for the newest.
    @return (bool): True only if the requested time is already written and further settlement is needed.
    """
    versions = await _typed_edge_versions(runner, ns, pref.id, _is_preference_type)
    target = next((e for e in versions if _revision(e) == (pref.revision if revision is None else revision)), None)
    if target is None or to_iso(_preference_of(target).event_time) != to_iso(when):
        return False
    groups = await _opposite_preference_versions(runner, ns, pref)
    invalidator = groups.get(pref.invalidated_by or "")
    if not invalidator:
        return False
    rival = _preference_of(max(invalidator, key=_revision))
    if not (
        rival.is_current
        and rival.created_at == pref.invalidated_known_at
        and any(_revision(e) == rival.revision - 1 and e["props"].get("invalidated_by") == pref.id for e in invalidator)
    ):
        return False
    newest = max(versions, key=_revision)
    start = _run_start([_preference_of(e) for e in versions])
    return bool(_preference_correction_rows(groups, newest, start, now()))


def _preference_correction_rows(
    groups: dict[str, list[dict]], newest: dict, start: datetime, at: datetime
) -> list[dict]:
    """Resettle the opposite preferences affected by a corrected start, using their stored ids.

    @param groups (dict[str, list[dict]]): opposite preference versions grouped by stored id.
    @param newest (dict): newest edge of the corrected preference.
    @param start (datetime): start of its current stretch.
    @param at (datetime): when the correction was written.
    @return (list[dict]): changed edge rows, with the corrected preference retired at most once.
    """
    pid = newest["props"]["id"]
    rows = []
    resumed: list[tuple[datetime, str]] = []
    restored = False
    for rival_id, rivals in sorted(groups.items()):
        rival_edge = max(rivals, key=_revision)
        rival = _preference_of(rival_edge)
        effective = effective_time(rival)
        if rival.is_current:
            revived = any(
                _revision(e) == rival.revision - 1 and e["props"].get("invalidated_by") == pid for e in rivals
            )
            if revived and start <= effective:
                resumed.append((effective, rival_id))
        elif rival.invalidated_by == pid:
            if start > effective:
                if rival.invalidated_at is None or aware(rival.invalidated_at) != start:
                    rows.append(_retired(rival_edge, pid, start, at))
            else:
                back = {
                    **rival_edge["props"],
                    "invalidated_at": None,
                    "invalidated_by": None,
                    "invalidated_known_at": None,
                    "is_current": True,
                    "revision": rival.revision + 1,
                    "created_at": to_iso(at),
                    "event_time": to_iso(effective),
                }
                rows.append({**rival_edge, "props": back})
                resumed.append((effective, rival_id))
                restored = True
    if resumed and (restored or newest["props"]["is_current"]):
        effective, rival_id = min(resumed)
        if not (
            newest["props"].get("invalidated_by") == rival_id
            and from_iso(newest["props"].get("invalidated_at")) == effective
            and _preference_of(max(groups[rival_id], key=_revision)).is_current
        ):
            rows.append(_retired(newest, rival_id, effective, at))
    return rows


async def _versions(runner: GraphPrimitives, ns: str, source_id: str) -> list[dict]:
    return await runner.child_nodes(ns, L_SOURCE, _ids.source_node_id(source_id), R_HAS_VERSION, L_SOURCE_VERSION)


async def source_targets(runner: GraphPrimitives, ns: str, source_id: str, only: str | None = None) -> set[str]:
    """List the entities and relations that have evidence from any version of a source not replaced, or left
    unfinished by a stopped code.index.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @param only (str | None): a version of the source, to list only the targets no other unreplaced version supports.
    @return (set[str]): the evidence target ids.
    """
    replaced = {row["id"] for row in await _versions(runner, ns, source_id) if not retirable(row)}
    fetch = partial(runner.match_nodes, ns, L_EVIDENCE, equals={"source_id": source_id})
    rows = [row for row in await _paged(fetch, page=_BATCH) if row.get("source_version") not in replaced]
    if only is None:
        return {row["target_id"] for row in rows}
    others = {row["target_id"] for row in rows if row.get("source_version") != only}
    return {row["target_id"] for row in rows if row.get("source_version") == only} - others


def relation_ids(relations: Iterable[RelationInput]) -> set[str]:
    """The ids some relations are stored under. @param relations (Iterable[RelationInput]): the relations, resolved.

    @return (set[str]): the ids.
    """
    return {r.id or _ids.relation_id(r.from_entity, r.type, r.to_entity) for r in relations}


async def returned_targets(
    runner: GraphPrimitives, ns: str, source_id: str | None, prior: Collection[str], facts: Extraction
) -> set[str]:
    """List the relations and preferences a source states again after its current versions stopped stating them.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str | None): the source whose text is replaced, or None for none.
    @param prior (Collection[str]): the ids the source's current versions support, from source_targets.
    @param facts (Extraction): the facts the source's new text states.
    @return (set[str]): the ids whose evidence from the source is all from replaced versions.
    """
    if not source_id:
        return set()
    stated = relation_ids(facts.relations)
    stated |= {p.id or _ids.preference_id(p.subject_entity, p.stance, p.key, p.value_entity) for p in facts.preferences}
    dropped = sorted(stated.difference(prior))
    rows = await _nodes_where(runner, ns, L_EVIDENCE, "target_id", dropped, equals={"source_id": source_id})
    return {row["target_id"] for row in rows}


async def resaved_targets(
    runner: GraphPrimitives, ns: str, source_id: str | None, version: str | None, facts: Extraction
) -> set[str]:
    """List the facts that come back when a replaced version of a source is saved again.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str | None): the source that saves the text, or None for none.
    @param version (str | None): the recorded version of the text, or None without a source.
    @param facts (Extraction): the facts the text states.
    @return (set[str]): what returned_targets lists, or nothing when the version is not a replaced one.
    """
    row = None if version is None else await runner.get_node(ns, L_SOURCE_VERSION, version)
    if source_id is None or row is None or row.get("replaced_by") is None:
        return set()
    prior = await source_targets(runner, ns, source_id)
    return await returned_targets(runner, ns, source_id, prior, facts)


async def first_statement(
    runner: GraphPrimitives, ns: str, source_id: str | None, facts: Extraction, warnings: Sequence[InsertWarning]
) -> bool:
    """Report whether a source with no stored evidence was never recorded, and states only entities and relations.

    Such a source has no version to replace and no fact that comes back, and nothing its insert reads after its first
    write depends on that write, so a store that can hold the writes commits them together.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str | None): the source, or None for none.
    @param facts (Extraction): the facts the source states.
    @param warnings (Sequence[InsertWarning]): what extraction reported; an incomplete source is not first stated.
    @return (bool): True for a source this insert writes for the first time.
    """
    if source_id is None or warnings or facts.preferences or facts.decisions:
        return False
    if await runner.node_exists(ns, L_SOURCE, _ids.source_node_id(source_id)):
        return False
    hold = getattr(runner, "hold_writes", None)
    if hold is not None:
        hold()
    return True


async def _version_nodes(runner: GraphPrimitives, ns: str, source_id: str) -> list[dict]:
    """List every version node of a source, linked or left unlinked by a failed insert.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @return (list[dict]): the version rows, by id.
    """
    fetch = partial(runner.match_nodes, ns, L_SOURCE_VERSION, equals={"source_id": source_id})
    return await _paged(fetch, page=_BATCH)


def retirable(row: Mapping[str, Any]) -> bool:
    """Report whether a source version still has facts to retire: none replaced it, or a stopped code.index left it
    unfinished.

    @param row (Mapping[str, Any]): the version row.
    @return (bool): True when it does.
    """
    return row.get("replaced_by") is None or bool(row.get("unfinished"))


def finished(row: dict) -> dict:
    """Take the mark of a stopped code.index off a version row. @return (dict): the row, unchanged without the mark."""
    return {**row, "unfinished": None} if row.get("unfinished") else row


def _unreplaced(rows: list[dict]) -> list[str]:
    """Keep the version ids no other version replaced, oldest first.

    @param rows (list[dict]): version rows.
    @return (list[str]): the version ids, by creation time and then id.
    """
    rows = [row for row in rows if row.get("replaced_by") is None]
    return [row["id"] for row in sorted(rows, key=lambda row: (row["created_at"], row["id"]))]


async def current_versions(runner: GraphPrimitives, ns: str, source_id: str) -> list[str]:
    """List the linked versions of a source that no other version replaced, oldest first.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @return (list[str]): the version ids, by creation time and then id.
    """
    return _unreplaced(await _versions(runner, ns, source_id))


async def stopped_sources(runner: GraphPrimitives, ns: str, source_ids: list[str]) -> set[str]:
    """List the sources a stopped insert left part way: one of their versions is marked unfinished, or one is neither
    linked nor replaced beside another that is not replaced. Texts added to one source are all linked, so they do not
    count.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_ids (list[str]): the source ids.
    @return (set[str]): the ids of those sources.
    """
    rows = await _nodes_where(runner, ns, L_SOURCE_VERSION, "source_id", source_ids)
    stopped = {row["source_id"] for row in rows if row.get("unfinished")}
    held = Counter(row["source_id"] for row in rows if row.get("replaced_by") is None)
    several = {source_id for source_id, count in held.items() if count > 1} - stopped
    loose = {r["id"]: r["source_id"] for r in rows if r["source_id"] in several and r.get("replaced_by") is None}
    links = await _edges_into(runner, ns, L_SOURCE, L_SOURCE_VERSION, "to_in", list(loose), type=R_HAS_VERSION)
    return stopped | {loose[version] for version in loose.keys() - {edge["to_id"] for edge in links}}


async def only_current_versions(runner: GraphPrimitives, ns: str, source_ids: list[str]) -> dict[str, dict]:
    """Read the linked version of each of many sources that has exactly one no other version replaced.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_ids (list[str]): the source ids.
    @return (dict[str, dict]): the version node of each such source, by source id.
    """
    parents = {_ids.source_node_id(source_id): source_id for source_id in source_ids}
    found = await _children_of(runner, ns, L_SOURCE, list(parents), R_HAS_VERSION, L_SOURCE_VERSION)
    current = {node_id: [row for row in rows if row.get("replaced_by") is None] for node_id, rows in found.items()}
    return {parents[node_id]: rows[0] for node_id, rows in current.items() if len(rows) == 1}


def waits(row: Mapping[str, Any]) -> bool:
    """Tell whether a stored source version still waits for its facts.

    The mark counts only with the incomplete mark, which every insert of the text clears, so facts that an older
    version of SelfGraph wrote end the wait too.

    @param row (Mapping[str, Any]): the version row, empty when absent.
    @return (bool): True for a version saved with facts="later" that nothing has written the facts of, or whose
        extraction failed.
    """
    return row.get("facts_state") is not None and bool(row.get("incomplete"))


def failed_in_part(row: Mapping[str, Any]) -> bool:
    """Tell whether a part of the last extraction of a stored source version failed, so the next one finishes it.

    @param row (Mapping[str, Any]): the version row, empty when absent.
    @return (bool): False for a complete version, and for one that only waits for its first extraction.
    """
    waiting = row.get("facts_state") == "waiting" and not _stored_json(row, "facts_json", {}, dict).get("partial")
    return bool(row.get("incomplete")) and not waiting


async def clear_marks(runner: GraphPrimitives, ns: str, rows: list[dict]) -> None:
    """Take the waiting mark off source versions, leaving no key of it behind.

    A null removes a property from a store that merges what it is given, and leaving the key out removes it from one
    that replaces the whole node, so each version is written both ways.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rows (list[dict]): the version rows.
    @return (None): nothing.
    """
    keys = ("incomplete", "unfinished", "facts_state", "facts_since", "facts_json")
    await runner.upsert_nodes(ns, L_SOURCE_VERSION, [(row["id"], {**row, **dict.fromkeys(keys)}) for row in rows])
    bare = [(row["id"], {key: value for key, value in row.items() if key not in keys}) for row in rows]
    await runner.upsert_nodes(ns, L_SOURCE_VERSION, bare)


async def waiting_versions(runner: GraphPrimitives, ns: str) -> list[dict]:
    """List the current source versions saved without their facts, whose facts still wait or failed, oldest save first.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @return (list[dict]): the version rows, by save time and then id.
    """
    fetch = partial(runner.match_nodes, ns, L_SOURCE_VERSION, any_of={"facts_state": ["waiting", "failed"]})
    rows = [row for row in await _paged(fetch, page=_BATCH) if waits(row) and row.get("replaced_by") is None]
    return sorted(rows, key=lambda row: (row["facts_since"], row["id"]))


async def retired_entities(runner: GraphPrimitives, ns: str, ids: list[str]) -> set[str]:
    """List the entities with evidence only from replaced source versions and no current relation, as a removed file's.

    An entity with no evidence, such as one written by hand, is never retired. Reading an entity's evidence stops at
    its first record from a version not replaced, so an entity named by many sources costs about one page; the read
    resumes after the last record id, so no record is read twice.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param ids (list[str]): the entity ids to judge.
    @return (set[str]): the retired entity ids.
    """
    held: set[str] = set()
    live: set[str] = set()
    replaced: dict[str, bool] = {}
    for batch in _batches(_dedup_list(ids)):
        open_, after = batch, None
        while open_:
            rows = await runner.match_nodes(ns, L_EVIDENCE, any_of={"target_id": open_}, limit=_LIVE_PAGE, id_gt=after)
            unseen = _dedup_list(sv for row in rows if (sv := row.get("source_version")) and sv not in replaced)
            found = await _nodes_by_id(runner, ns, L_SOURCE_VERSION, unseen)
            replaced.update((sv, bool(found.get(sv, {}).get("replaced_by"))) for sv in unseen)
            for row in rows:
                if row.get("source_version") == KEPT.source_version:
                    continue
                held.add(row["target_id"])
                if not replaced.get(row.get("source_version") or "", False):
                    live.add(row["target_id"])
            if len(rows) < _LIVE_PAGE:
                break
            open_, after = [eid for eid in open_ if eid not in live], rows[-1]["id"]
    stale = sorted(held - live)
    fetch = partial(list_relations, runner, ns, from_entity=None, type=None, to_entity=None)
    linked: set[str] = set()
    for batch in _batches(stale):
        for rel in await _paged(partial(fetch, from_in=batch), page=_BATCH):
            linked.add(rel.from_entity)
        for rel in await _paged(partial(fetch, to_in=batch), page=_BATCH):
            linked.add(rel.to_entity)
    return set(stale) - linked


async def live_ranked(
    runner: GraphPrimitives, ns: str, ranked: list[_Ranked], k: int, entity_id: Callable[[_Ranked], str]
) -> list[_Ranked]:
    """Keep the first k ranked items whose entity is not retired, judging a doubling window at a time.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param ranked (list[_Ranked]): the items, best first.
    @param k (int): the most items to keep.
    @param entity_id (Callable[[_Ranked], str]): the entity id of an item.
    @return (list[_Ranked]): up to k items whose entity is not retired, in their order.
    """
    kept: list[_Ranked] = []
    start, size = 0, k + _LIVE_SLACK
    while len(kept) < k and start < len(ranked):
        window = ranked[start : start + size]
        retired = await retired_entities(runner, ns, [entity_id(item) for item in window])
        kept.extend(item for item in window if entity_id(item) not in retired)
        start, size = start + size, size * 2
    return kept[:k]


async def synced_sources(runner: GraphPrimitives, ns: str, folder: str) -> dict[str, str | None]:
    """Map each source id a sync of one folder recorded in a namespace to the directory that sync read it from.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param folder (str): the folder key the sync stored on each source.
    @return (dict[str, str | None]): each source id, sorted, with its stored directory or None.
    """
    out: dict[str, str | None] = {}
    fetch = partial(runner.match_nodes, ns, L_SOURCE, equals={"sync_folder": folder})
    async for page in _keyset(lambda after, limit: fetch(id_gt=after, limit=limit)):
        out.update((row["source_id"], row.get("sync_path")) for row in page)
    return dict(sorted(out.items()))


async def unsynced_sources(
    runner: GraphPrimitives, ns: str, source_ids: list[str], folder: str, path: str | None
) -> list[str]:
    """Keep the sources that do not hold the folder key and directory of a sync, so only those need mark_synced.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_ids (list[str]): the source ids.
    @param folder (str): the folder key.
    @param path (str | None): the directory the sync read the sources from, or None to accept any stored one.
    @return (list[str]): the ids to mark, in the given order; a source that is not stored is one of them.
    """
    nodes = await _nodes_by_id(runner, ns, L_SOURCE, [_ids.source_node_id(source_id) for source_id in source_ids])
    props = {"sync_folder": folder} if path is None else {"sync_folder": folder, "sync_path": path}
    return [s for s in source_ids if any(nodes.get(_ids.source_node_id(s), {}).get(k) != v for k, v in props.items())]


async def mark_synced(runner: GraphPrimitives, ns: str, source_ids: list[str], folder: str, path: str | None) -> None:
    """Store the folder key and directory of the sync that wrote some sources, on those that do not hold them.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_ids (list[str]): the source ids.
    @param folder (str): the folder key.
    @param path (str | None): the directory the sync read the sources from, or None to keep the stored one.
    @return (None): nothing.
    """
    nodes = await _nodes_by_id(runner, ns, L_SOURCE, [_ids.source_node_id(source_id) for source_id in source_ids])
    props = {"sync_folder": folder} if path is None else {"sync_folder": folder, "sync_path": path}
    rows = [(k, {**node, **props}) for k, node in nodes.items() if any(node.get(p) != v for p, v in props.items())]
    if rows:
        await runner.upsert_nodes(ns, L_SOURCE, rows)


async def stored_schema(runner: GraphPrimitives, ns: str) -> dict | None:
    """Read the schema stored for a namespace.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @return (dict | None): the stored schema document, or None when the namespace stores none.
    """
    props = await runner.get_node(ns, L_SCHEMA, L_SCHEMA)
    return None if props is None else _stored_json(props, "schema_json", None, dict)


async def store_schema(runner: GraphPrimitives, ns: str, schema: BaseModel) -> None:
    """Store a namespace's schema, replacing the one stored before.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param schema (Schema): the schema.
    @return (None): nothing.
    """
    document = schema.model_dump(mode="json", by_alias=True)
    await runner.upsert_node(ns, L_SCHEMA, L_SCHEMA, {"id": L_SCHEMA, "schema_json": _dumps(document)})


async def write_generation(runner: GraphPrimitives, ns: str) -> str | None:
    """Read the tokens the writes to a namespace stored, so a cached read can tell the namespace changed.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @return (str | None): every token node's id and token, or None before the first write.
    """
    rows = await runner.match_nodes(ns, L_WRITE_GENERATION)
    return " ".join(sorted(f"{row.get('id')}={row.get('token')}" for row in rows)) or None


def _apply_gen(gen: str | None, slot: str, token: str) -> str:
    """Apply one bumped slot to a write-generation string.

    @param gen (str | None): prior generation. @param slot (str): slot id. @param token (str): token.
    @return (str): updated generation.
    """
    slots = dict(part.split("=", 1) for part in (gen or "").split() if "=" in part)
    slots[slot] = token
    return " ".join(sorted(f"{k}={v}" for k, v in slots.items()))


async def bump_write_generation(runner: GraphPrimitives, ns: str) -> tuple[str, str]:
    """Store a new random token in a random one of a namespace's token nodes, as part of the write that changed it.

    @param runner (GraphPrimitives): graph runner, inside the write's transaction.
    @param ns (str): namespace.
    @return (tuple[str, str]): the slot id and token written.
    """
    slot, token = f"{L_WRITE_GENERATION}{secrets.randbelow(_WRITE_GENERATION_SLOTS)}", secrets.token_hex(16)
    await runner.upsert_node(ns, L_WRITE_GENERATION, slot, {"id": slot, "token": token})
    return slot, token


async def replace_source(
    runner: GraphPrimitives,
    ns: str,
    source_id: str,
    version: str,
    stale: Iterable[str],
    at: datetime,
    known: datetime,
    restated: bool = False,
    was_current: bool = False,
) -> tuple[list[str], list[InsertWarning], list[tuple[str, dict]], SourceCounts]:
    """Make one version of a source replace its others: mark them replaced_at and replaced_by, so retrieval stops
    quoting them, and retire the current relations and preferences among some candidates whose every evidence record
    is from one of them, as a newer fact retires one: invalidated_at is set and nothing is deleted. Such a decision
    is marked reversed. Each version keeps its
    replacements, with when each was written and undone, in replacements_json for known_at reads.

    A relation with evidence from the given version, or from a version of another source that was not itself
    replaced, stays current, and so does one also written without a source, and a certified one, with a
    "certified_kept" warning. Evidence recorded by hand has no stored version and always counts.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @param version (str): the source version just recorded; it is stored as invalidated_by.
    @param stale (Iterable[str]): the ids the source supported before and the new version did not produce again.
    @param at (datetime): the insert's effective time, for a version it stores or restores.
    @param known (datetime): the timestamp of the insert that recorded the new version.
    @param restated (bool): the write restated the whole source, so a candidate it did not produce again is retired
        at the insert's effective time even when its evidence is from the version just recorded, as when the text is
        unchanged but what it yields is not.
    @param was_current (bool): the kept version was linked and current before recording it again.
    @return (tuple[list[str], list[InsertWarning], list[tuple[str, dict]], SourceCounts]): the retired relation ids,
        one warning per decision, the version marks still to write last, and the counts to pass to keep_witnesses once
        they are written.
    """
    stored = None if restated else await runner.get_node(ns, L_SOURCE_VERSION, version)
    if stored is not None and stored.get("replaced_by") is None:
        at = _source_version_start(stored, _stored_json(stored, "replacements_json", [], list))
    return await _supersede_source(runner, ns, source_id, version, version, stale, at, known, restated, was_current)


async def revive_version(
    runner: GraphPrimitives, ns: str, source_id: str, version: str, at: datetime, known: datetime
) -> None:
    """Make a replaced version of a source current again, when its content is saved again without replace_source.

    The source's other versions stay as they are.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @param version (str): the replaced version that was saved again.
    @param at (datetime): the insert's effective time, when the version counts again.
    @param known (datetime): the timestamp of the write.
    @return (None): nothing.
    """
    row = await runner.get_node(ns, L_SOURCE_VERSION, version)
    if row is None or row.get("replaced_by") is None:
        return
    history = _stored_json(row, "replacements_json", [], list)
    if history:
        history[-1].update(until=to_iso(known), valid_until=to_iso(at))
    mark = {**row, "replaced_at": None, "replaced_by": None, "replacements_json": _dumps(history)}
    targets = await _version_targets(runner, ns, source_id, version)
    whole, hubs = await lock_hubs(runner, ns, targets)
    await _drop_witnesses(runner, ns, targets)
    counted = await _restored_counts(runner, ns, source_id, targets, whole, {version: mark})
    await _write_source_counts(runner, ns, counted.counts)
    await runner.upsert_node(ns, L_SOURCE_VERSION, version, mark)
    await keep_witnesses(
        runner, ns, SourceCounts({t: counted.counts[t] for t in hubs}, counted.evidence), [(version, mark)]
    )


async def _restored_counts(
    runner: GraphPrimitives,
    ns: str,
    source_id: str,
    targets: list[str],
    whole: SourceCounts,
    marks: Mapping[str, dict],
    read: Mapping[str, list[dict]] | None = None,
) -> SourceCounts:
    """Count the live sources of targets as they are once some version marks of one source are stored, reading only
    that source's evidence of a target with a whole count.

    The write that brings a replaced version back may first have added evidence to it and counted the source for that.
    The witness then names the evidence, so all evidence of that target is read instead. The evidence returned leaves
    out the source's own, so a witness that names evidence of a replaced version is only ever from such a write.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source whose versions change.
    @param targets (list[str]): the entity and relation ids.
    @param whole (SourceCounts): the whole counts, from lock_hubs.
    @param marks (Mapping[str, dict]): the unwritten version rows by id.
    @param read (Mapping[str, list[dict]] | None): the evidence rows the caller already read, by target id.
    @return (SourceCounts): each target's count, and stored evidence of its other sources, if known.
    """
    held = [t for t in targets if t in whole.counts]
    own = await _nodes_where(runner, ns, L_EVIDENCE, "target_id", held, equals={"source_id": source_id})
    before, after = await _live_sources(runner, ns, own), await _live_sources(runner, ns, own, marks)
    unsure = {r["target_id"] for r in own if r["id"] in whole.evidence[r["target_id"]]}.difference(before)
    rest = [t for t in targets if t not in whole.counts or t in unsure]
    read = read or {}
    support = await _nodes_where(runner, ns, L_EVIDENCE, "target_id", [t for t in rest if t not in read])
    support += [row for rows in read.values() for row in rows]
    live = await _live_sources(runner, ns, support, marks)
    counts = {t: len(live.get(t, ())) for t in rest}
    counts.update((t, whole.counts[t] - (t in before) + (t in after)) for t in held if t not in unsure)
    evidence = {t: [] for t in rest} | {r["target_id"]: [r["id"]] for r in support if r["source_id"] != source_id}
    mine = {r["id"] for r in own}
    evidence.update((t, [e for e in whole.evidence[t] if e not in mine]) for t in held if t not in unsure)
    return SourceCounts(counts, evidence)


async def restated_by_held(runner: GraphPrimitives, ns: str, ids: Iterable[str], facts: Sequence[HeldFact]) -> set[str]:
    """List the relations, preferences, and decisions among some ids that link the same entities as a held fact.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param ids (Iterable[str]): the candidate ids.
    @param facts (Sequence[HeldFact]): the held facts; each step of a held decision counts as one.
    @return (set[str]): the candidates whose ends are all named by one held fact.
    """
    keys = ("from_entity", "to_entity", "subject_entity", "value_entity", "actor_entity", "outcome_entity")
    held_rows = cast("list[dict[str, Any]]", [held.fact for held in facts])
    rows = [row for fact in held_rows for row in (fact, *(fact.get("steps") or []))]
    ends = {frozenset(row[key] for key in keys if (row.get(key) or "").strip()) for row in rows}
    return await held_targets(runner, ns, ids, ends, every=True)


async def held_targets(
    runner: GraphPrimitives,
    ns: str,
    ids: Iterable[str],
    groups: Collection[frozenset[str]],
    every: bool = False,
    titles: Collection[str] = (),
) -> set[str]:
    """List the entities among some ids with one of some names, the relations, preferences, and decisions that touch
    one, and the decisions with one of some titles.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param ids (Iterable[str]): the candidate ids.
    @param groups (Collection[frozenset[str]]): sets of entity names or aliases to look for, matched by canonical name.
    @param every (bool): list only the relations, preferences, and decisions whose every end has a name of one set.
    @param titles (Collection[str]): decision titles to look for, ignoring case.
    @return (set[str]): the candidates of such a name, with an endpoint, subject, value, actor, or outcome of one, or
        with such a title.
    """
    candidates = sorted(set(ids)) if titles or any(groups) else []
    traces = await _nodes_by_id(runner, ns, L_TRACE, candidates)
    ends: dict[str, set[str]] = {}
    for rid in candidates:
        if rid in traces:
            ends[rid] = {e for e in (traces[rid].get("actor_entity"), traces[rid].get("outcome_entity")) if e}
        elif (edge := await runner.get_current_edge(ns, rid)) is not None:
            ends[rid] = {edge["props"].get("subject_entity") or edge["from_id"], edge["to_id"]}
        elif not every:
            ends[rid] = {rid}
    rows = await _nodes_by_id(runner, ns, L_ENTITY, sorted({e for held in ends.values() for e in held}))
    called = {
        eid: {(row["type"], _ids._canonical_name(row["type"], n)) for n in [row["name"], *(row.get("aliases") or [])]}
        for eid, row in rows.items()
    }
    types = {row["type"] for row in rows.values()}
    wanted_titles = set(map(_ids._fold_name, titles))
    found = {rid for rid, row in traces.items() if _ids._fold_name(row["title"].strip()) in wanted_titles}
    for names in groups:
        wanted = {(etype, _ids._canonical_name(etype, n)) for etype in types for n in names}
        named = {eid for eid, own in called.items() if own & wanted}
        found.update(rid for rid, held in ends.items() if held & named and (not every or held <= named))
    return found


async def keep_held(
    runner: GraphPrimitives,
    ns: str,
    source_id: str,
    version: str,
    held: set[str],
    stale: set[str],
    evidence: list[Evidence],
    known: datetime,
) -> set[str]:
    """Record a version's evidence for the facts it keeps because of a dropped or held item, with the property values
    the versions it replaces gave them and it does not.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @param version (str): the version that keeps them.
    @param held (set[str]): the ids to keep, from held_targets and restated_by_held.
    @param stale (set[str]): the ids the version did not produce again.
    @param evidence (list[Evidence]): the version's source-level evidence.
    @param known (datetime): the timestamp of the write.
    @return (set[str]): the ids recorded.
    """
    if not held:
        return set()
    rows = await _nodes_where(runner, ns, L_EVIDENCE, "target_id", sorted(held), equals={"source_id": source_id})
    versions = await _evidence_versions(runner, ns, rows)
    gave: dict[str, dict[str, Any]] = {}
    fresh: dict[str, dict[str, Any]] = {}
    for row in sorted(rows, key=_evidence_order):
        if not versions.get(row["source_version"], {}).get("replaced_by"):
            said = fresh if row["source_version"] == version else gave
            said.setdefault(row["target_id"], {}).update(evidence_values(row).get("properties", {}))
    values = {
        t: {"properties": left}
        for t, props in gave.items()
        if (left := {k: v for k, v in props.items() if k not in fresh.get(t, {})})
    }
    entities = await _nodes_by_id(runner, ns, L_ENTITY, sorted(held))
    kept = {t for t in held if t in values or (t in stale and t not in entities)}
    await record_evidence(runner, ns, sorted(kept), evidence, known, values)
    return kept


def _evidence_order(row: Mapping[str, Any]) -> tuple[str, str]:
    """The sort key that puts evidence rows oldest first.

    @param row (Mapping[str, Any]): the stored evidence row.
    @return (tuple[str, str]): when it was recorded, then its id.
    """
    return row.get("created_at") or "", row["id"]


def _values_left(
    sets: list[tuple[datetime, dict[str, Any]]],
    ended: Collection[str],
    rows: list[dict],
    versions: Mapping[str, dict],
    active: Callable[[dict], bool],
    by_hand: Collection[tuple[int, str]] = (),
) -> dict[str, Any]:
    """Take the property values only withdrawn source versions stated off a target's newest properties.

    Each goes back to the newest value the target held that evidence which still counts states or that was written by
    hand, else to the newest one such evidence states, or is dropped. A value counts as written by hand when by_hand
    has it, or when no source stated it at the time it was stored and no later write cleared its key.

    @param sets (list[tuple[datetime, dict[str, Any]]]): the target's property sets and when each was stored, oldest
        first.
    @param ended (Collection[str]): the source versions being withdrawn.
    @param rows (list[dict]): the target's evidence rows, oldest first.
    @param versions (Mapping[str, dict]): the stored source versions of the rows, by id.
    @param active (Callable[[dict], bool]): whether a row still counts.
    @param by_hand (Collection[tuple[int, str]]): the values known to be written by hand (see _hand_sets).
    @return (dict[str, Any]): the properties left.
    """
    out = dict(sets[-1][1])
    stated: dict[str, list[tuple[dict, Any, dict[Hashable, tuple[str, str]]]]] = {}
    for row in rows:
        values = evidence_values(row)
        for key, value in values.get("properties", {}).items():
            spans = {
                i: (_OPEN if s is None else s[0] or "", s[1] if s else _OPEN) for i, s in _ended(values, key).items()
            }
            stated.setdefault(key, []).append((row, value, {**spans, _json_key(value): (_OPEN, _OPEN)}))
    for key, said in stated.items():
        gone = [value for row, value, _ in said if row["source_version"] in ended]
        live = [value for row, value, _ in said if active(row)]
        if key not in out or not any(_json_equal(out[key], value) for value in gone):
            continue
        cleared = False
        for i in range(len(sets) - 1, -1, -1):
            at, props = sets[i]
            if key not in props:
                cleared = True
                continue
            value = props[key]
            if i and key in sets[i - 1][1] and _json_equal(sets[i - 1][1][key], value):
                continue
            index, stored = _json_key(value), to_iso(at) or ""
            by_source = any(
                _known_by(wrote := from_iso(row.get("created_at")), at)
                and (wrote == at or index == newest or begun == stored or (begun == _OPEN and stored < end != _OPEN))
                and not _replaced_by(versions.get(row["source_version"]), at)
                for row, value_now, spans in said
                for newest in [_json_key(value_now)]
                for begun, end in [spans.get(index, ("", ""))]
            )
            own = not cleared and ((i, key) in by_hand or not by_source)
            if own or any(_json_equal(value, other) for other in live):
                out[key] = value
                break
        else:
            if live:
                out[key] = live[-1]
            else:
                del out[key]
    return out


async def withdraw_values(
    runner: GraphPrimitives, ns: str, source_id: str, marks: list[tuple[str, dict]], known: datetime
) -> tuple[dict[str, Any], list[InsertWarning]]:
    """Take the property values only the source versions being replaced stated off the entities and current relations
    they back (see _values_left). An entity keeps its earlier properties in its history, and a relation gets a new
    revision that starts when the version was replaced. When its current version takes effect later, the version valid
    now loses the values too while something still states it, and the later one keeps its start. A certified relation
    keeps its values, with a warning.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @param marks (list[tuple[str, dict]]): the version marks replace_source returned, not written yet.
    @param known (datetime): the timestamp of the write.
    @return (tuple[dict[str, Any], list[InsertWarning]]): each changed entity and relation by id, and a warning per
        certified relation.
    """
    marked = dict(marks)
    stored = await _nodes_by_id(runner, ns, L_SOURCE_VERSION, list(marked))
    ended = {sv: row["replaced_at"] for sv, row in marks if row["replaced_by"] and not stored[sv].get("replaced_by")}
    found = await _nodes_where(runner, ns, L_EVIDENCE, "source_version", sorted(ended), equals={"source_id": source_id})
    targets = sorted({row["target_id"] for row in found if evidence_values(row).get("properties")})
    if not targets:
        return {}, []
    rids = [t for t in targets if lower(t.partition(":")[0]) == "relation"]
    eids = [t for t in targets if lower(t.partition(":")[0]) != "relation"]
    ends = {e["from_id"] for edges in (await _relation_versions(runner, ns, rids)).values() for e in edges}
    await _lock_nodes(runner, ns, L_ENTITY, sorted(ends.union(eids)))
    backing: dict[str, list[dict]] = {}
    evidence = await _nodes_where(runner, ns, L_EVIDENCE, "target_id", targets)
    for row in sorted(evidence, key=_evidence_order):
        backing.setdefault(row["target_id"], []).append(row)
    versions = await _evidence_versions(runner, ns, evidence)

    def active(row: dict) -> bool:
        sv = row["source_version"]
        return not (marked.get(sv) or versions.get(sv, {})).get("replaced_by")

    def stands(row: dict) -> bool:
        return hand_stands(row) if is_hand(row) else active(row)

    changed: dict[str, Any] = {}
    by_type: dict[str, list[tuple[str, dict]]] = {}
    for eid, node in (await _nodes_by_id(runner, ns, L_ENTITY, eids)).items():
        old = _stored_json(node, "properties_json", {}, dict)
        history = _stored_json(node, "history_json", [], list)
        starts = [_parse_iso(at) for at in (node["created_at"], *(h["until"] for h in history))]
        sets = list(zip(starts, [*(h["properties"] for h in history), old], strict=True))
        new = _values_left(sets, ended, backing.get(eid, []), versions, active, _hand_sets(history))
        if not _json_equal(new, old):
            props = {**node, **property_history(node, new, known)}
            props.update(properties_json=_dumps(new), updated_at=to_iso(known))
            by_type.setdefault(node["type"], []).append((eid, props))
            changed[eid] = decode_entity(props)
    for etype, group in by_type.items():
        for batch in _batches(group):
            await runner.upsert_nodes(ns, L_ENTITY, batch, extra_label=etype)

    updates: list[tuple[str, Mapping[str, Any]]] = []
    warnings: list[InsertWarning] = []
    for rid, edges in (await _relation_versions(runner, ns, rids)).items():
        revisions = [_relation_of(e) for e in sorted(edges, key=_revision)]
        current = revisions[-1]
        if not current.is_current:
            continue
        sets = [(aware(r.created_at), r.properties) for r in revisions]
        new = _values_left(sets, ended, backing[rid], versions, active)
        edge = await _valid_now(runner, ns, current)
        was = current if edge is None else _relation_of(edge)
        seen = [s for s, r in zip(sets, revisions, strict=True) if r.revision <= was.revision]
        ahead = {to_iso(r.created_at) for r in revisions if r.revision > was.revision}
        said = [row for row in backing[rid] if row.get("created_at") not in ahead]
        recorded = {row.get("created_at") for row in said}
        backed = any(map(stands, said)) or any(to_iso(at) not in recorded for at, _ in seen)
        now_new = _values_left(seen, ended, backing[rid], versions, active) if backed else was.properties
        if _json_equal(new, current.properties) and _json_equal(now_new, was.properties):
            continue
        if current.certified_at is not None or was.certified_at is not None:
            message = f"relation {rid} is certified, so it keeps property values source {source_id} no longer states"
            warnings.append(InsertWarning(code="certified_kept", message=message))
            continue
        at = max(_parse_iso(ended[r["source_version"]]) for r in backing[rid] if r["source_version"] in ended)
        moved = [effective_time(r) < at and (r.event_time is not None or at < known) for r in (current, was)]
        stays = not moved[1] or _json_equal(now_new, was.properties)
        change = {
            "set_properties": {k: v for k, v in new.items() if not _json_equal(v, current.properties[k])},
            "remove_properties": [k for k in current.properties if k not in new],
            "event_time": at if moved[0] else None,
            "valid_now": (now_new, was.event_time if stays else at),
            "values": [],
        }
        updates.append((rid, change))
    if updates:
        changed.update((r.id, r) for r in await update_relations(runner, ns, updates, known=known))
    return changed, warnings


async def remove_source(
    runner: GraphPrimitives,
    ns: str,
    source_id: str,
    at: datetime,
    known: datetime,
    caps: Mapping[str, RelationCap] | None = None,
    values: bool = True,
    erased: Collection[str] = (),
    resumes: bool = False,
) -> tuple[list[str], list[InsertWarning]] | None:
    """Retire a source that is gone, as replace_source retires what a new version no longer states: every current
    version, linked or not, is marked replaced by the newest of them, which each retired relation stores as
    invalidated_by. The retired relations' max_count endpoints are then settled again, bringing back a relation they
    had displaced, by max_count or the LLM judge, that another source still states. The versions are marked last, so
    on an auto-commit store a retry after a failed attempt still finds the source current and finishes the counts.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @param at (datetime): when the source stopped stating its facts.
    @param known (datetime): the timestamp of the write.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @param values (bool): take back the property values and aliases only the source stated (see withdraw_values).
    @param erased (Collection[str]): the ids of the preferences about to be deleted for good, which no longer count as
        having held until they were retired.
    @param resumes (bool): mark the versions unfinished first, for code.index, whose next run finishes a stopped one.
    @return (tuple[list[str], list[InsertWarning]] | None): the retired relation ids and one warning per decision, or
        None when no version of the source is current.
    """
    await lock_keys(runner, ns, [_ids.source_node_id(source_id)])
    rows = [row for row in await _version_nodes(runner, ns, source_id) if retirable(row)]
    if not rows:
        return None
    current = _unreplaced(rows) or [row["id"] for row in rows]
    if resumes:
        await runner.upsert_nodes(ns, L_SOURCE_VERSION, [(row["id"], {**row, "unfinished": True}) for row in rows])
    stale = await source_targets(runner, ns, source_id)
    retired, warnings, marks, counted = await _supersede_source(
        runner, ns, source_id, None, current[-1], stale, at, known, erased=erased
    )
    await _resettle_retired(
        runner, ns, retired, caps, known, partial(_stated_elsewhere, runner, ns, source_id), overrides=dict(marks)
    )
    if values:
        await drop_withdrawn_aliases(runner, ns, stale, known, marks)
        warnings += (await withdraw_values(runner, ns, source_id, marks, known))[1]
    if marks:
        await runner.upsert_nodes(ns, L_SOURCE_VERSION, marks)
    await keep_witnesses(runner, ns, counted, marks)
    return retired, warnings


async def retire_source(
    runner: GraphPrimitives,
    ns: str,
    source_id: str,
    at: datetime,
    known: datetime,
    caps: Mapping[str, RelationCap] | None = None,
) -> tuple[list[str], list[InsertWarning]] | None:
    """Retire a stored source as remove_source does, failing when the namespace never stored it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @param at (datetime): when the source stopped stating its facts.
    @param known (datetime): the timestamp of the write.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @return (tuple[list[str], list[InsertWarning]] | None): what remove_source returns.
    """
    if await runner.get_node(ns, L_SOURCE, _ids.source_node_id(source_id)) is None:
        raise NotFoundError("Source", source_id, namespace=ns)
    return await remove_source(runner, ns, source_id, at, known, caps)


async def _entities_held(
    runner: GraphPrimitives, ns: str, eids: list[str], gone: set[str], refs: Mapping[str, str | None]
) -> set[str]:
    """List the entities to keep: those entities.create made, and those a relation, preference, or decision outside
    some ids still references.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eids (list[str]): the entity ids.
    @param gone (set[str]): the relation, preference, and decision ids that do not count.
    @param refs (Mapping[str, str | None]): the about_entity or outcome_entity each preference or decision an erase
        changes is left with; any other keeps its stored one.
    @return (set[str]): the entity ids to keep.
    """
    if not eids:
        return set()
    wanted, owners = set(eids), {_ids.profile_id(eid): eid for eid in eids}
    stored, outgoing, incoming, valued, authored, considered, about = await _reads(
        runner,
        lambda: _nodes_by_id(runner, ns, L_ENTITY, eids),
        lambda: _edges_into(runner, ns, L_ENTITY, L_ENTITY, "from_in", eids),
        lambda: _edges_into(runner, ns, L_ENTITY, L_ENTITY, "to_in", eids),
        lambda: _edges_into(runner, ns, L_PROFILE, L_ENTITY, "to_in", eids),
        lambda: _edges_into(runner, ns, L_PROFILE, None, "from_in", list(owners)),
        lambda: _edges_into(runner, ns, L_TRACE, L_ENTITY, "to_in", eids, type=R_CONSIDERED),
        lambda: _preferences_about(runner, ns, wanted),
    )
    held = {eid for eid, props in stored.items() if props.get("manual")}
    for edge in (*outgoing, *incoming, *valued, *authored):
        if (_is_relation_type(edge["type"]) or _is_preference_type(edge["type"])) and edge["props"]["id"] not in gone:
            held.update({owners.get(edge["from_id"], edge["from_id"]), edge["to_id"]} & wanted)
    held.update(edge["to_id"] for edge in considered if edge["from_id"] not in gone)
    left = gone.union(refs)
    held.update(edge["props"]["about_entity"] for edge in about if edge["props"]["id"] not in left)
    for key, but in (("actor_entity", gone), ("outcome_entity", left)):
        held.update(row[key] for row in await _nodes_where(runner, ns, L_TRACE, key, eids) if row["id"] not in but)
    return held.union(wanted.intersection(refs.values()))


async def _drop_merges(
    runner: GraphPrimitives, ns: str, merges: list[str], skip: set[str], targets: Collection[str]
) -> None:
    """Delete merge records with their entries, so none can be undone, and take their ids off the evidence they moved.
    Evidence that names an absorbed entity names its survivor instead, as no record leads there any more.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param merges (list[str]): the merge record ids.
    @param skip (set[str]): evidence ids about to be deleted, left as they are.
    @param targets (Collection[str]): the preferences to check for an absorbed entity named before another one.
    @return (None): nothing.
    """
    records, entries = await _reads(
        runner,
        lambda: _nodes_by_id(runner, ns, L_MERGE, merges),
        lambda: _nodes_where(runner, ns, L_MERGE_ENTRY, "merge_id", merges),
    )
    moved = [_stored_json(row, "value_json", {}, dict) for row in entries if row.get("kind") == "rewrite"]
    backed = _dedup_list([*(row["survivor_id"] for row in records.values()), *(rw["id"] for rw in moved)])
    doomed, changed = set(merges), []
    for row in await _nodes_where(runner, ns, L_EVIDENCE, "target_id", backed):
        via = evidence_via(row)
        kept = _dedup_list(via_of(m for m in entry.split() if m not in doomed) for entry in via)
        if row["id"] not in skip and kept != via:
            changed.append((row["id"], {**row, "via": kept}))
    for batch in _batches(changed):
        await runner.upsert_nodes(ns, L_EVIDENCE, batch)
    live = sorted((r for r in records.values() if not r.get("reverted_at")), key=lambda r: (r["created_at"], r["id"]))
    stored = await _nodes_by_id(runner, ns, L_ENTITY, sorted({row["absorbed_id"] for row in live}))
    for row in live:
        if row["absorbed_id"] not in stored:
            await rename_stated_refs(runner, ns, targets, {row["absorbed_id"]: row["survivor_id"]})
    for batch in _batches([row["id"] for row in entries]):
        await runner.delete_nodes(ns, L_MERGE_ENTRY, batch)
    for batch in _batches(list(records)):
        await runner.delete_nodes(ns, L_MERGE, batch)


def _unstated(
    properties: Mapping[str, Any],
    at: int,
    gone: Mapping[str, Until],
    kept: Mapping[str, Until],
    left: Mapping[str, Until],
) -> dict[str, Any]:
    """Take the property values only an erased source stated off one of the property sets a target held.

    A key still holding a value the source stated, which no other evidence states too, goes back to the newest value in
    left, or is dropped when there is none. A value written since by hand or by another source stays.

    @param properties (Mapping[str, Any]): the properties.
    @param at (int): the place of the set among those the target held.
    @param gone (Mapping[str, Until]): the values the erased source stated, from _stated_until.
    @param kept (Mapping[str, Until]): the values other evidence states, from _stated_until.
    @param left (Mapping[str, Until]): the values a key can go back to, from _stated_until.
    @return (dict[str, Any]): the properties left.
    """
    out = dict(properties)
    for key, (until, _) in gone.items():
        others = kept.get(key, ({}, None))[0]
        index = _json_key(out.get(key))
        if key not in out or until.get(index, -1) < at or others.get(index, -1) >= at:
            continue
        if key in left:
            out[key] = left[key][1]
        else:
            del out[key]
    return out


def _kept_over(
    rows: list[dict],
    versions: Mapping[str, dict],
    source_id: str,
    sets: list[tuple[datetime, dict[str, Any]]],
    by_hand: Collection[tuple[int, str]] = (),
    certifications: Sequence[Sequence[Mapping[str, Any]]] = (),
) -> set[str]:
    """The property keys whose value a target keeps without a source, though no current source states it: replacing the
    others would have left it (see _values_left), or did while the target was certified.

    @param rows (list[dict]): the target's evidence rows, oldest first, those of the source included.
    @param versions (Mapping[str, dict]): the stored source versions of the rows, by id.
    @param source_id (str): the source.
    @param sets (list[tuple[datetime, dict[str, Any]]]): the target's property sets and when each was stored, oldest
        first.
    @param by_hand (Collection[tuple[int, str]]): the values known to be written by hand (see _hand_sets).
    @param certifications (Sequence[Sequence[Mapping[str, Any]]]): the decoded certifications_json of each set, none for
        an entity.
    @return (set[str]): the keys of the newest set.
    """
    old = sets[-1][1]
    gone = {
        row["source_version"]
        for row in rows
        if row["source_id"] == source_id or versions.get(row["source_version"], {}).get("replaced_by")
    }
    left = _values_left(sets, gone, rows, versions, lambda row: row["source_version"] not in gone, by_hand)
    kept = {key for key, value in left.items() if _json_equal(value, old[key])}
    for row in rows if certifications else ():
        ends = _stored_json(versions.get(row["source_version"], {}), "replacements_json", [], list)
        for at in [r["known_at"] for r in ends if not r.get("until") and row["source_id"] != source_id]:
            then = max(bisect_left([start for start, _ in sets], _parse_iso(at)) - 1, 0)
            if any(c["at"] < at and (c.get("until") is None or at <= c["until"]) for c in certifications[then]):
                said = evidence_values(row).get("properties", {}).items()
                kept.update(k for k, v in said if all(k in p and _json_equal(p[k], v) for _, p in sets[then:]))
    return kept


def _named(rows: Iterable[dict]) -> set[str]:
    """The aliases some evidence rows gave their target, folded to compare.

    @param rows (Iterable[dict]): the evidence rows.
    @return (set[str]): the folded aliases.
    """
    return {casefold(_clean_text(a)) for row in rows for a in evidence_values(row).get("aliases", [])}


async def _unstate(
    runner: GraphPrimitives,
    ns: str,
    source_id: str,
    erased: list[dict],
    others: list[dict],
    targets: Iterable[str],
    source: Sequence[dict],
) -> None:
    """Take the property values and aliases only an erased source stated off the entities and relations that stay,
    every relation version and earlier entity property set included.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the erased source.
    @param erased (list[dict]): the erased source's evidence rows.
    @param others (list[dict]): the other evidence rows of the targets it backs.
    @param targets (Iterable[str]): the entity and relation ids that stay.
    @param source (Sequence[dict]): the erased source's versions as stored before the erase.
    @return (None): nothing.
    """
    staying = set(targets)
    gone = _statements(row for row in erased if row["target_id"] in staying)
    others = [row for row in others if row["target_id"] in gone and evidence_values(row)]
    versions = await _evidence_versions(runner, ns, others)
    backing: dict[str, list[dict]] = {}
    for row in sorted([*others, *erased], key=_evidence_order):
        backing.setdefault(row["target_id"], []).append(row)
    stored = versions | {row["id"]: row for row in source}
    kept = _statements(others)
    current = _statements(r for r in others if not versions.get(r["source_version"], {}).get("replaced_by"))
    rids = [t for t in gone if lower(t.partition(":")[0]) == "relation"]
    rows = []
    for rid, edges in (await _relation_versions(runner, ns, rids)).items():
        edges = sorted(edges, key=_revision)
        sets = [_stored_json(edge["props"], "properties_json", {}, dict) for edge in edges]
        starts = [edge["props"]["created_at"] for edge in edges]
        values, also = _stated_until(gone[rid], sets, starts), _stated_until(kept.get(rid, []), sets, starts)
        left = _stated_until(current.get(rid, []), sets, starts)
        stamped = list(zip(map(_parse_iso, starts), sets, strict=True))
        certified = [_stored_json(edge["props"], "certifications_json", [], list) for edge in edges]
        over = _kept_over(backing[rid], stored, source_id, stamped, (), certified) & also.keys()
        for at, (edge, old) in enumerate(zip(edges, sets, strict=True)):
            if edge is edges[-1]:
                new = _unstated(old, at, values, {**left, **{key: also[key] for key in over}}, left)
            else:
                new = _unstated(old, at, values, also, also)
            if not _json_equal(new, old):
                rows.append(
                    (edge["type"], edge["from_id"], edge["to_id"], {**edge["props"], "properties_json": _dumps(new)})
                )
    for batch in _batches(rows):
        await runner.create_edges(ns, L_ENTITY, L_ENTITY, batch)
    by_type: dict[str, list[tuple[str, dict]]] = {}
    for eid, node in (await _nodes_by_id(runner, ns, L_ENTITY, [t for t in gone if t not in rids])).items():
        dropped = _named(gone[eid]) - _named(kept.get(eid, []))
        old = _stored_json(node, "properties_json", {}, dict)
        history = _stored_json(node, "history_json", [], list)
        sets = [*(h["properties"] for h in history), old]
        starts = ["", *(h["until"] for h in history)]
        values = _stated_until(gone[eid], sets, starts, _hand_sets(history))
        also = _stated_until(kept.get(eid, []), sets, starts)
        left = _stated_until(current.get(eid, []), sets, starts)
        stay = [_unstated(h["properties"], i, values, also, {}) for i, h in enumerate(history)]
        stamped = list(zip(map(_parse_iso, [node["created_at"], *starts[1:]]), sets, strict=True))
        over = _kept_over(backing[eid], stored, source_id, stamped, _hand_sets(history)) & also.keys()
        stay.append(_unstated(old, len(history), values, {**left, **{key: also[key] for key in over}}, left))
        props = {
            **node,
            "aliases": [a for a in node.get("aliases") or [] if casefold(_clean_text(a)) not in dropped],
            "properties_json": _dumps(stay[-1]),
        }
        props.update(_marks_props(node, _trim_marks(alias_marks(node), dropped), props["aliases"]))
        if history:
            for i, h in enumerate(history):
                history[i] = {**h, "properties": stay[i]}
                if wrote := h.get("by_hand"):
                    was, new = sets[i + 1], stay[i + 1]
                    history[i]["by_hand"] = [k for k in wrote if k in new and _json_equal(new[k], was.get(k))]
            props["history_json"] = _dumps(history)
        if props != node:
            by_type.setdefault(node["type"], []).append((eid, props))
    for etype, group in by_type.items():
        for batch in _batches(group):
            await runner.upsert_nodes(ns, L_ENTITY, batch, extra_label=etype)


def _keeps_all(node: dict, gone: list[dict], kept: list[dict], current: list[dict]) -> bool:
    """Whether an entity loses nothing with an erased source, judged by the evidence of some of its other sources.

    Evidence of more sources never turns a yes into a no, as long as every record of a source is given at once. The
    newest properties must stand by every record and by the current ones alone, since _unstate may use either.

    @param node (dict): the stored entity.
    @param gone (list[dict]): what the erased source stated of it, from _statements.
    @param kept (list[dict]): what the other sources given stated of it.
    @param current (list[dict]): the part of kept from versions not replaced.
    @return (bool): True when no value or alias has to go.
    """
    dropped, marks = _named(gone) - _named(kept), alias_marks(node)
    if dropped & _folded(node.get("aliases") or []) or _trim_marks(marks, dropped) != _trim_marks(marks, ()):
        return False
    history = _stored_json(node, "history_json", [], list)
    sets = [*(h["properties"] for h in history), _stored_json(node, "properties_json", {}, dict)]
    starts = ["", *(h["until"] for h in history)]
    values = _stated_until(gone, sets, starts, _hand_sets(history))
    also, left = _stated_until(kept, sets, starts), _stated_until(current, sets, starts)
    held = [*((i, also) for i in range(len(sets))), (len(history), left)]
    return all(len(_unstated(sets[i], i, values, by, {})) == len(sets[i]) for i, by in held)


async def _unchanged_hubs(
    runner: GraphPrimitives, ns: str, source_id: str, erased: list[dict], hubs: Collection[str]
) -> set[str]:
    """List the entities that lose nothing with an erased source, reading the evidence of a few other sources only
    for those that hold something it stated. Any other entity needs all its evidence read.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the erased source.
    @param erased (list[dict]): its evidence rows.
    @param hubs (Collection[str]): the ids of stored entities.
    @return (set[str]): the ids of those that stay as they are.
    """
    gone = _statements(row for row in erased if row["target_id"] in hubs)
    nodes = await _nodes_by_id(runner, ns, L_ENTITY, sorted(gone))
    unsure = [eid for eid in sorted(gone) if not _keeps_all(nodes[eid], gone[eid], [], [])]
    pages = [
        partial(runner.match_nodes, ns, L_EVIDENCE, equals={"target_id": eid}, limit=_ERASE_SAMPLE) for eid in unsure
    ]
    found = [row for page in await _reads(runner, *pages) for row in page if row["source_id"] != source_id]
    rows: list[dict] = []
    for batch in _batches(unsure):
        for of in _batches(_dedup_list(row["source_id"] for row in found)):
            fetch = partial(runner.match_nodes, ns, L_EVIDENCE, any_of={"target_id": batch, "source_id": of})
            rows += await _paged(fetch, page=_BATCH)
    versions = await _evidence_versions(runner, ns, rows)
    kept = _statements(rows)
    current = _statements(row for row in rows if not versions.get(row["source_version"], {}).get("replaced_by"))
    changed = {e for e in unsure if not _keeps_all(nodes[e], gone[e], kept.get(e, []), current.get(e, []))}
    return set(hubs) - changed


async def _unstate_deleted(runner: GraphPrimitives, ns: str, source_id: str) -> None:
    """Take the values only an erased source stated off the relation versions that tombstones keep.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the erased source.
    @return (None): nothing.
    """
    changed = []
    async for page in scan_nodes(runner, ns, L_TOMBSTONE):
        for row in page:
            stated = _stored_json(row, "stated_json", [], list)
            others = [r for r in stated if r["source_id"] != source_id]
            if len(others) == len(stated):
                continue
            versions = _stored_json(row, "versions_json", [], list)
            sets = [_loads(v["properties_json"], {}) for v in versions]
            starts = [v["created_at"] for v in versions]
            gone = _stated_until((r for r in stated if r["source_id"] == source_id), sets, starts)
            kept = _stated_until(others, sets, starts)
            versions = [
                {**v, "properties_json": _dumps(_unstated(old, i, gone, kept, kept))}
                for i, (v, old) in enumerate(zip(versions, sets, strict=True))
            ]
            changed.append((row["id"], {**row, "versions_json": _dumps(versions), "stated_json": _dumps(others)}))
    for batch in _batches(changed):
        await runner.upsert_nodes(ns, L_TOMBSTONE, batch)


async def _merged_into(runner: GraphPrimitives, ns: str, eids: Iterable[str]) -> dict[str, str]:
    """Find the stored entity each entity id now stands for: itself, or the one merges folded it into.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eids (Iterable[str]): the entity ids.
    @return (dict[str, str]): each id to the stored entity's, an id of no stored entity left out.
    """
    found = {eid: eid for eid in eids}
    pending, seen = dict(found), {eid: {eid} for eid in found}
    while pending:
        stored = await _nodes_by_id(runner, ns, L_ENTITY, sorted(set(pending.values())))
        pending = {eid: to for eid, to in pending.items() if to not in stored}
        rows = await _nodes_where(runner, ns, L_MERGE, "absorbed_id", sorted(set(pending.values())))
        rows = sorted((r for r in rows if not r.get("reverted_at")), key=lambda r: r["created_at"])
        into = {r["absorbed_id"]: r["survivor_id"] for r in rows}
        pending = {eid: into[to] for eid, to in pending.items() if to in into and into[to] not in seen[eid]}
        for eid, to in pending.items():
            seen[eid].add(to)
        found.update(pending)
    stored = await _nodes_by_id(runner, ns, L_ENTITY, sorted(set(found.values())))
    return {eid: to for eid, to in found.items() if to in stored}


async def _merges_keeping(runner: GraphPrimitives, ns: str, erased: list[dict], others: list[dict]) -> list[str]:
    """Find the merges whose record keeps a value that only an erased source stated of a preference or decision it
    rewrote.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param erased (list[dict]): the erased source's evidence rows.
    @param others (list[dict]): the other evidence rows of the targets it backs.
    @return (list[str]): the merge ids.
    """
    gone: dict[str, dict[str, list[Any]]] = {}
    kept: dict[str, dict[str, list[Any]]] = {}
    for held, rows in ((gone, erased), (kept, others)):
        for row in rows:
            for key, said in evidence_values(row).get("said", {}).items():
                values = held.setdefault(row["target_id"], {}).setdefault(key, [])
                values.extend(v for v, *_ in said if v is not None)
    if not gone:
        return []
    fetch = partial(runner.match_nodes, ns, L_MERGE_ENTRY, equals={"kind": "rewrite"})
    entries = [(row["merge_id"], _stored_json(row, "value_json", {}, dict)) for row in await _paged(fetch, page=_BATCH)]
    facts = [(merge, rw) for merge, rw in entries if rw["kind"] in _FACT_FIELDS]
    became: dict[str, set[str]] = {}
    for _, rw in facts:
        became.setdefault(rw["original"].get("id") or rw["id"], set()).add(rw["id"])
    refs = {rw[side].get(k) for _, rw in facts for side in ("original", "rewritten") for k in _REF_FIELDS}
    refs |= {v for held in (gone, kept) for keys in held.values() for k in _REF_FIELDS for v in keys.get(k, [])}
    now_at = await _merged_into(runner, ns, refs - {None})

    def same(key: str, left: Any, right: Any) -> bool:
        """Compare two values, an entity id as the entity it now stands for.

        @param key (str): the key, as _fact_values gives it.
        @param left (Any): the first value.
        @param right (Any): the second value.
        @return (bool): whether they are the same value.
        """
        if key in _REF_FIELDS:
            left, right = now_at.get(left, left), now_at.get(right, right)
        return _same_value(key, left, right)

    found = []
    for merge, rw in facts:
        reached = pending = {rw["original"].get("id") or rw["id"], rw["id"]}
        while pending:
            pending = {to for fact in pending for to in became.get(fact, ())} - reached
            reached = reached | pending
        held = [kv for side in ("original", "rewritten") for kv in _fact_values(rw["kind"], rw[side]).items()]
        if any(
            any(same(key, value, v) for v in gone[fact].get(key, []))
            and not any(same(key, value, v) for v in kept.get(fact, {}).get(key, []))
            for fact in reached & gone.keys()
            for key, value in held
        ):
            found.append(merge)
    return _dedup_list(found)


async def _unstate_facts(
    runner: GraphPrimitives, ns: str, erased: list[dict], others: list[dict], targets: Iterable[str], write: bool
) -> dict[str, str | None]:
    """Take the property values and fields only an erased source stated off the preferences and decisions that stay,
    every preference version included. Each goes back to what other evidence had last stated by then, or a removal.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param erased (list[dict]): the erased source's evidence rows.
    @param others (list[dict]): the other evidence rows of the targets it backs.
    @param targets (Iterable[str]): the ids that stay, of any kind.
    @param write (bool): store the changes, or only work out the references they leave.
    @return (dict[str, str | None]): the about_entity or outcome_entity each preference or decision it changes is
        left with, by id.
    """
    kinds = {t: kind for t in targets if (kind := lower(t.partition(":")[0])) in _FACT_FIELDS}

    def statements(rows: list[dict]) -> dict[str, dict[str, list[list[Any]]]]:
        """The statements the rows of those preferences keep.

        @param rows (list[dict]): evidence rows.
        @return (dict[str, dict[str, list[list[Any]]]]): by target and key, oldest first.
        """
        out: dict[str, dict[str, list[list[Any]]]] = {}
        for row in sorted(rows, key=lambda r: r["id"]):
            for key, said in evidence_values(row).get("said", {}).items() if row["target_id"] in kinds else ():
                out.setdefault(row["target_id"], {}).setdefault(key, []).extend(said)
        for said in (s for keys in out.values() for s in keys.values()):
            said.sort(key=lambda s: s[1])
        return out

    gone, kept = statements(erased), statements(others)
    refs = [(held, t, k) for held in (gone, kept) for t in gone if t in held for k in _REF_FIELDS if k in held[t]]
    now_at = await _merged_into(runner, ns, {ref for held, t, k in refs for ref, *_ in held[t][k] if ref is not None})
    for held, t, k in refs:
        given = [s for s in held[t][k] if held is gone or s[0] is None or s[0] in now_at]
        held[t][k] = [[now_at.get(ref, ref), at, via] for ref, at, via in given]

    def left(target: str, held: Mapping[str, Any], at: str) -> dict[str, Any]:
        """The values left of a stored version.

        @param target (str): the preference id.
        @param held (Mapping[str, Any]): the values it holds, as _fact_values gives them.
        @param at (str): when it was written.
        @return (dict[str, Any]): the values that stay, with other evidence's given back.
        """
        out = dict(held)
        for key, said in gone[target].items():
            value = held.get(key)
            if value is not None and key in _REF_FIELDS:
                value = now_at.get(value, value)
            same = partial(_same_value, key, value)
            given = [when for v, when, _ in said if same(v) and (v is not None or when <= at)]
            if not given:
                continue
            also = kept.get(target, {}).get(key, [])
            last = max((when for when in given if when <= at), default="")
            before = [v for v, when, _ in also if when <= last][-1:]
            if not any(map(same, [*before, *(v for v, when, _ in also if when > last)])):
                out[key] = next((v for v, when, _ in reversed(also) if when <= at), None)
        return {k: v for k, v in out.items() if v is not None}

    refs_left: dict[str, str | None] = {}
    rows = []
    for pid in (t for t in gone if kinds[t] == "preference"):
        for edge in sorted(await _typed_edge_versions(runner, ns, pid, _is_preference_type), key=_revision):
            props = edge["props"]
            stored = {**props, "properties": _stored_json(props, "properties_json", {}, dict)}
            held = _fact_values("preference", stored)
            new = left(pid, held, props["created_at"])
            refs_left[pid] = new.get("about_entity")
            if not _json_equal(new, held):
                strength = new.get("strength")
                given = {k.partition(".")[2]: v for k, v in new.items() if k.startswith("properties.")}
                changed = {"strength": None if strength is None else float(strength), "about_entity": refs_left[pid]}
                changed["properties_json"] = _dumps(given)
                rows.append((edge["type"], edge["from_id"], edge["to_id"], {**props, **changed}))
    for batch in _batches(rows if write else []):
        await runner.create_edges(ns, L_PROFILE, L_ENTITY, batch)
    for trace in await get_traces(runner, ns, [t for t in gone if kinds[t] == "decision"]):
        held = _fact_values("decision", trace.model_dump())
        new = left(trace.id, held, cast(str, to_iso(now())))
        refs_left[trace.id] = new.get("outcome_entity")
        if write and new != held:
            await upsert_trace(
                runner,
                ns,
                tid=trace.id,
                step_rel_ids=[s.relation_id for s in trace.steps],
                created_at=trace.created_at,
                updated_at=trace.updated_at,
                **{k: new.get(k) for k in _FACT_FIELDS["decision"]},
                alternative_entities=[
                    a for a in trace.alternative_entities if a != refs_left[trace.id] or a == trace.outcome_entity
                ],
                **trace.model_dump(include={"title", "actor_entity", "status", "event_time"}),
            )
    return refs_left


async def erase_source(
    runner: GraphPrimitives,
    ns: str,
    source_id: str,
    caps: Mapping[str, RelationCap] | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Erase a stored source for good: retire it, delete the facts only it wrote and the merges that moved
    its evidence, settle the max_count endpoints and what the LLM judge retired only after those deletes so a fact
    they displaced comes back from its own start, take its own values off what stays and tombstones, then delete
    its evidence, passages, versions, and node. A fact or entity also written without a source is kept, and so is an
    entity that a kept fact still references, marked KEPT so the next source is not taken for a second writer. Who
    first wrote a preference or decision that stays is recorded, as HAND or in the sourced_from of its other evidence,
    since erasing the source takes the proof away.

    An entity with a whole source count (see lock_hubs) has other sources, so all its evidence is read only when the
    source may be the only one that stated something it holds, or still counts once retired.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @param dry_run (bool): only count what would go and write nothing.
    @return (dict[str, Any]): the delete counts, the erased fact ids, and the counts of versions, passages, and
        evidence records removed.
    """
    node_id = _ids.source_node_id(source_id)
    if not dry_run:
        await lock_keys(runner, ns, [node_id])
    if await runner.get_node(ns, L_SOURCE, node_id) is None:
        raise NotFoundError("Source", source_id, namespace=ns)
    fetch = partial(runner.match_nodes, ns, L_EVIDENCE, equals={"source_id": source_id})
    rows = await _paged(fetch, page=_BATCH)
    evidence = [row["id"] for row in rows]
    targets = _dedup_list(row["target_id"] for row in rows)
    hubs = set((await lock_hubs(runner, ns, targets, lock=not dry_run))[0].counts)
    support = await _evidence_of(runner, ns, [target for target in targets if target not in hubs])
    unrelated = (row for held_rows in support.values() for row in held_rows if row["source_id"] != source_id)
    others = [row for row in unrelated if row["source_version"] != KEPT.source_version]
    hand = await _written_by_hand(runner, ns, targets, support)
    shared = {row["target_id"] for row in others if row["source_version"] != EDITED.source_version} | hand | hubs
    kinds: dict[str, list[str]] = {"relation": [], "preference": [], "decision": [], "entity": []}
    for target in targets:
        if target not in shared:
            kind = lower(target.partition(":")[0])
            kinds[kind if kind in kinds else "entity"].append(target)
    stepped = await _traces_touching_relations(runner, ns, kinds["relation"])
    kinds["decision"] = _dedup_list([*kinds["decision"], *sorted(stepped)])
    gone = {*kinds["relation"], *kinds["preference"], *kinds["decision"]}
    refs = await _unstate_facts(runner, ns, rows, others, shared - gone, False)
    held = await _entities_held(runner, ns, kinds["entity"], gone, refs)
    kinds["entity"] = [eid for eid in kinds["entity"] if eid not in held]
    merges = _dedup_list(m for row in rows for entry in evidence_via(row) for m in entry.split())
    merges = _dedup_list([*merges, *await _merges_keeping(runner, ns, rows, others)])
    stored = await _version_nodes(runner, ns, source_id)
    versions = [row["id"] for row in stored]
    chunks = await _edges_into(runner, ns, L_SOURCE_VERSION, L_CHUNK, "from_in", versions, type=R_HAS_CHUNK)
    counts: dict[str, Any] = {
        **_NO_DELETES,
        "warnings": [],
        "erased": sorted(gone.union(kinds["entity"])),
        "source_versions": len(versions),
        "passages": len(chunks),
        "evidence": len(evidence),
    }
    if dry_run:
        return counts
    starts = await _first_written(runner, ns, sorted(shared))
    told = [
        {**r, "sourced_from": to_iso(starts[t])} for r in others if (t := r["target_id"]) in starts and t not in hand
    ]
    recorded = {row["target_id"]: row for row in others if row["source_version"] == HAND.source_version}
    for tid in sorted(hand):
        row = recorded.get(tid) or encode_evidence_props(ns=ns, id=_hand_id(tid), target_id=tid, evidence=HAND)
        told.append({**row, "created_at": to_iso(starts[tid])})
    told += [encode_evidence_props(ns=ns, id=_hand_id(e, KEPT), target_id=e, evidence=KEPT) for e in sorted(held)]
    for batch in _batches([(row["id"], row) for row in told]):
        await runner.upsert_nodes(ns, L_EVIDENCE, batch)
    known = now()
    retired = await remove_source(runner, ns, source_id, known, known, values=False, erased=kinds["preference"])
    versions_of = await _relation_versions(runner, ns, kinds["relation"])
    newest = [max(edges, key=_revision) for edges in versions_of.values()]
    for eid in sorted({e["from_id"] for e in newest}):
        await runner.lock_node(ns, L_ENTITY, eid)
    deleted = [await delete_relations(runner, ns, kinds["relation"], caps, keep_properties=False, erasing=source_id)]
    kept = [rid for rid in (retired[0] if retired else []) if rid not in gone]
    stated = partial(_stated_elsewhere, runner, ns, source_id)
    heirs = _successors(newest)
    moved = {rid: by for rid, by in heirs.items() if by is not None}
    await repoint_retired(runner, ns, [e for e in newest if e["props"]["id"] in moved], moved, True)
    counts["restored_relations"] += await _resettle_retired(runner, ns, kept, caps, known, stated, ended=True)
    back = await _freed_by(runner, ns, [e for e in newest if heirs.get(e["props"]["id"], "") is None], stated, True)
    counts["restored_relations"] += await resettle_endpoints(runner, ns, [], caps, known, only=stated, back=back)
    for pid in kinds["preference"]:
        if await _typed_edge_versions(runner, ns, pid, _is_preference_type):
            deleted.append(await delete_preference(runner, ns, pid))
    counts["deleted_decisions"] += await _delete_traces(runner, ns, dict.fromkeys(kinds["decision"], ()))
    await _unstate_facts(runner, ns, rows, others, shared - gone, True)
    deleted.append(await delete_entities(runner, ns, kinds["entity"], caps))
    for result in deleted:
        for key in _NO_DELETES:
            counts[key] += result[key]
        counts["warnings"] += result.get("warnings", [])
    counted = await _live_sources(runner, ns, [row for row in rows if row["target_id"] in shared])
    unchanged = await _unchanged_hubs(runner, ns, source_id, rows, hubs)
    unread = await _evidence_of(runner, ns, sorted(hubs.difference(unchanged - counted.keys())))
    others += [row for held_rows in unread.values() for row in held_rows if row["source_id"] != source_id]
    await _unstate(runner, ns, source_id, rows, others, shared.union(held) - unchanged, stored)
    await _unstate_deleted(runner, ns, source_id)
    await _drop_merges(runner, ns, merges, set(evidence), shared)
    whole, _ = await lock_hubs(runner, ns, shared)
    await _drop_witnesses(runner, ns, sorted(shared.union(held) - whole.counts.keys()))
    left = await _live_sources(runner, ns, [row for row in others if row["target_id"] in counted])
    await _write_source_counts(runner, ns, {target: len(left.get(target, ())) for target in counted})
    for label, ids in ((L_EVIDENCE, evidence), (L_CHUNK, [e["to_id"] for e in chunks]), (L_SOURCE_VERSION, versions)):
        for batch in _batches(ids):
            await runner.delete_nodes(ns, label, batch)
    await runner.delete_node(ns, L_SOURCE, node_id)
    return counts


async def _source_infos(runner: GraphPrimitives, ns: str, sources: list[dict]) -> list[SourceInfo]:
    """Describe stored sources: their versions, the current one, when each was retired, and what it backs.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param sources (list[dict]): the source nodes.
    @return (list[SourceInfo]): the sources, in the given order.
    """
    source_ids = [row["source_id"] for row in sources]
    versions_of: dict[str, list[dict]] = {}
    for row in await _nodes_where(runner, ns, L_SOURCE_VERSION, "source_id", source_ids):
        versions_of.setdefault(row["source_id"], []).append(row)
    marked = [v["id"] for rows in versions_of.values() for v in rows if v.get("replaced_by") is not None]
    links = await _edges_into(runner, ns, L_SOURCE, L_SOURCE_VERSION, "to_in", marked, type=R_HAS_VERSION)
    replaced = {edge["to_id"] for edge in links}
    targets: dict[str, set[str]] = {}
    for batch in _batches(source_ids):
        async for rows in _pages(partial(runner.match_nodes, ns, L_EVIDENCE, any_of={"source_id": batch}), _BATCH):
            for row in rows:
                if row.get("source_version") not in replaced:
                    targets.setdefault(row["source_id"], set()).add(row["target_id"])
    return [
        _source_info(row, versions_of.get(row["source_id"], []), targets.get(row["source_id"], ())) for row in sources
    ]


def _source_info(row: dict, stored: list[dict], targets: Iterable[str]) -> SourceInfo:
    """Describe one stored source from its version nodes and the ids it backs.

    @param row (dict): the source node.
    @param stored (list[dict]): its version nodes.
    @param targets (Iterable[str]): the ids with evidence from a version of it that was not replaced.
    @return (SourceInfo): the source.
    """
    rows = sorted(stored, key=lambda v: (v["created_at"], v["id"]))
    current = _unreplaced(rows)
    ended = [aware(_parse_iso(v["replaced_at"])) for v in rows if v.get("replaced_at")]
    kinds = {"relation": 0, "preference": 0, "decision": 0, "entity": 0}
    for target in targets:
        kind = target.partition(":")[0]
        kinds[kind if kind in kinds else "entity"] += 1
    versions = [decode_source_version(v) for v in rows]
    return SourceInfo(
        id=row["id"],
        source_id=row["source_id"],
        source_version=current[-1] if current else None,
        versions=versions,
        created_at=versions[0].created_at if versions else None,
        retired_at=max(ended) if ended and not current else None,
        entities=kinds["entity"],
        relations=kinds["relation"],
        preferences=kinds["preference"],
        decisions=kinds["decision"],
    )


async def get_source(runner: GraphPrimitives, ns: str, source_id: str) -> SourceInfo | None:
    """Look up a stored source by its id.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @return (SourceInfo | None): the source, or None when the namespace never stored it.
    """
    row = await runner.get_node(ns, L_SOURCE, _ids.source_node_id(source_id))
    return None if row is None else (await _source_infos(runner, ns, [row]))[0]


async def source_quotes(
    runner: GraphPrimitives, ns: str, source_id: str, at: AsOf | None
) -> list[tuple[str, Evidence]]:
    """List the evidence that quotes a source for a current relation, leaving out records from replaced versions.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @param at (AsOf | None): the default read's time (see read_at), whose scheduled versions decide what is current.
    @return (list[tuple[str, Evidence]]): each relation id with its evidence, by evidence id; raises NotFoundError
        when the source is not stored and no evidence cites it.
    """
    fetch = partial(runner.match_nodes, ns, L_EVIDENCE, equals={"source_id": source_id})
    rows = await _paged(fetch, page=_BATCH)
    if not rows and await runner.get_node(ns, L_SOURCE, _ids.source_node_id(source_id)) is None:
        raise NotFoundError("Source", source_id, namespace=ns)
    quoted = [row for row in rows if (row.get("quote") or "").strip()]
    versions = await _evidence_versions(runner, ns, quoted)
    live = [row for row in quoted if not versions.get(row["source_version"], {}).get("replaced_by")]
    edges = await _relation_versions(runner, ns, _dedup_list(row["target_id"] for row in live))
    current = {rid for rid, found in edges.items() if any(edge["props"]["is_current"] for edge in found)}
    for rid, version in ((at.scheduled if at is not None else None) or {}).items():
        (current.discard if version is None else current.add)(rid)
    return [(row["target_id"], decode_evidence(row)) for row in live if row["target_id"] in current]


async def list_sources(
    runner: GraphPrimitives, ns: str, *, skip: int, limit: int, after: str | None = None
) -> list[SourceInfo]:
    """List stored sources in id order.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param skip (int): rows to skip.
    @param limit (int): maximum rows.
    @param after (str | None): list only sources whose node id sorts after this one, for keyset paging.
    @return (list[SourceInfo]): the sources.
    """
    rows = await runner.match_nodes(ns, L_SOURCE, skip=skip, limit=limit, id_gt=after)
    return await _source_infos(runner, ns, rows)


async def _evidence_of(runner: GraphPrimitives, ns: str, ids: Iterable[str]) -> dict[str, list[dict]]:
    """Read the evidence rows of some targets.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param ids (Iterable[str]): the target ids.
    @return (dict[str, list[dict]]): the rows by target id, without the targets that have none.
    """
    support: dict[str, list[dict]] = {}
    for row in await _nodes_where(runner, ns, L_EVIDENCE, "target_id", list(ids)):
        support.setdefault(row["target_id"], []).append(row)
    return support


async def _source_support(
    runner: GraphPrimitives, ns: str, source_id: str, keep: str | None, ids: Iterable[str], restated: bool = False
) -> tuple[dict[str, list[dict]], Callable[[dict], bool]]:
    """Read the evidence of some targets, and tell which records still count once a source keeps only one version.

    Evidence recorded by hand has no stored version and always counts, and so does the record of a hand write until
    the end relations.end gave the relation.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @param keep (str | None): the version of the source that stays current, or None when none does.
    @param ids (Iterable[str]): the target ids.
    @param restated (bool): evidence from this source no longer counts, whatever its version.
    @return (tuple[dict[str, list[dict]], Callable[[dict], bool]]): the evidence rows by target id, and whether a row
        still counts.
    """
    support = await _evidence_of(runner, ns, ids)
    others = _dedup_list(r["source_version"] for rows in support.values() for r in rows if r["source_id"] != source_id)
    replaced = {
        sv for sv, row in (await _nodes_by_id(runner, ns, L_SOURCE_VERSION, others)).items() if row.get("replaced_by")
    }

    def active(r: dict) -> bool:
        if is_hand(r):
            return hand_stands(r)
        if r["source_version"] == f"{r['source_id']}:manual":
            return True
        if r["source_id"] == source_id:
            return not restated and r["source_version"] == keep
        return r["source_version"] not in replaced

    return support, active


async def drop_stand_ins(runner: GraphPrimitives, ns: str, source_id: str, ids: Iterable[str], stand_in: str) -> None:
    """Delete the stand-in entities only withdrawn versions of a source stated, not edited since, that no fact uses.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source that no longer states them.
    @param ids (Iterable[str]): the candidate ids, of any kind.
    @param stand_in (str): the type extraction gives a name it could not type.
    @return (None): nothing.
    """
    found = await _nodes_by_id(runner, ns, L_ENTITY, sorted(ids))
    found = {eid: row for eid, row in found.items() if row.get("type") == stand_in and not row.get("placeholder")}
    if not found:
        return
    support, active = await _source_support(runner, ns, source_id, None, list(found), restated=True)
    loose = [
        eid
        for eid, row in found.items()
        if support.get(eid)
        and not any(map(active, support[eid]))
        and all(_known_by(from_iso(r.get("created_at")), from_iso(row["created_at"])) for r in support[eid])
        and any(_known_by(from_iso(row.get("updated_at")), from_iso(r.get("created_at"))) for r in support[eid])
    ]
    if not loose:
        return
    used = {
        eid
        for edge in [
            *await _edges_into(runner, ns, L_ENTITY, L_ENTITY, "from_in", loose, current_only=True),
            *await _edges_into(runner, ns, L_ENTITY, L_ENTITY, "to_in", loose, current_only=True),
            *await _edges_into(runner, ns, L_PROFILE, L_ENTITY, "to_in", loose, current_only=True),
        ]
        for eid in (edge["from_id"], edge["to_id"])
    }
    profiles = [_ids.profile_id(eid) for eid in loose]
    for edge in await _edges_into(runner, ns, L_PROFILE, None, "from_in", profiles, current_only=True):
        used.add(edge["props"]["subject_entity"])
    used.update(edge["props"]["about_entity"] for edge in await _preferences_about(runner, ns, set(loose)))
    tids = {*await _traces_touching_entities(runner, ns, loose), *await _traces_naming_entities(runner, ns, loose)}
    for trace in await get_traces(runner, ns, sorted(tids)):
        if trace.status != "reversed":
            used.update(e for e in (trace.actor_entity, trace.outcome_entity, *trace.alternative_entities) if e)
            used.update(e for step in trace.steps for e in (step.from_entity, step.to_entity))
    await delete_entities(runner, ns, [eid for eid in loose if eid not in used])


async def _stated_elsewhere(runner: GraphPrimitives, ns: str, source_id: str, ids: list[str]) -> set[str]:
    """Keep the relations no source withdrew besides one: stated by hand, by a current version of another source, or
    with no evidence at all.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source whose evidence does not count.
    @param ids (list[str]): the relation ids.
    @return (set[str]): the ids kept.
    """
    support, active = await _source_support(runner, ns, source_id, None, ids)
    return {rid for rid in ids if not support.get(rid) or any(map(active, support[rid]))}


async def _first_written(runner: GraphPrimitives, ns: str, ids: list[str]) -> dict[str, datetime]:
    """Read when some preferences and decisions were written, or rewritten since a source retired them.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param ids (list[str]): the candidate ids, of any kind.
    @return (dict[str, datetime]): the time by id, without the ids of other kinds and those still retired.
    """
    traces = await _nodes_by_id(runner, ns, L_TRACE, ids)
    starts = {tid: from_iso(traces[tid]["created_at"]) for tid in ids if tid in traces}
    for tid in ids:
        if tid in traces or not tid.startswith("preference:"):
            continue
        edges = sorted(await _typed_edge_versions(runner, ns, tid, _is_preference_type), key=_revision)
        cut = max((i + 1 for i, e in enumerate(edges) if _by_source(e["props"].get("invalidated_by"))), default=0)
        if cut < len(edges):
            starts[tid] = from_iso(edges[cut]["props"]["created_at"])
    return starts


async def _written_by_hand(
    runner: GraphPrimitives, ns: str, ids: list[str], support: Mapping[str, list[dict]]
) -> set[str]:
    """Keep the preferences and decisions with the record of a hand write, and those no current source stated when
    written, or rewritten since a source retired.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param ids (list[str]): the candidate ids.
    @param support (Mapping[str, list[dict]]): the evidence rows by target id.
    @return (set[str]): the ids written by hand.
    """
    starts = await _first_written(runner, ns, ids)
    support = {tid: [r for r in support.get(tid, []) if r["source_version"] != EDITED.source_version] for tid in starts}
    versions = await _evidence_versions(runner, ns, [r for tid in starts for r in support.get(tid, [])])
    return {
        tid
        for tid, start in starts.items()
        if any(map(is_hand, support.get(tid, [])))
        or not any(
            r.get("sourced_from")
            and _known_by(start, from_iso(r["sourced_from"]))
            or r.get("created_at")
            and _known_by(from_iso(r["created_at"]), start)
            and not _replaced_by(versions.get(r["source_version"]), start)
            for r in support.get(tid, [])
        )
    }


async def keep_hand_written(
    runner: GraphPrimitives, ns: str, source_id: str, dec: DecisionTraceInput, stored: DecisionTrace
) -> tuple[DecisionTraceInput, list[InsertWarning]] | None:
    """Keep every stored value of a decision written by hand over the ones a source states.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source that states the decision.
    @param dec (DecisionTraceInput): the decision as the source states it.
    @param stored (DecisionTrace): the stored trace with the same id.
    @return (tuple[DecisionTraceInput, list[InsertWarning]] | None): the decision to write, with a "stored_kept"
        warning when the source gives another value, or None when the stored one was not written by hand.
    """
    support = {stored.id: await _nodes_where(runner, ns, L_EVIDENCE, "target_id", [stored.id])}
    if not await _written_by_hand(runner, ns, [stored.id], support):
        return None
    held = {name: getattr(stored, name) for name in type(dec).model_fields}
    held["steps"] = [step.relation_id for step in stored.steps]
    given = {
        **dict(dec),
        "title": _ids.normalize_text(dec.title),
        "alternative_entities": _dedup_list(dec.alternative_entities),
        "event_time": dec.event_time and aware(dec.event_time),
    }
    kept = [name for name in held if name != "id" and given[name] not in (None, [], held[name])]
    message = (
        f"decision {stored.id} was written by hand, so it keeps its stored {', '.join(kept)} over what source "
        f"{source_id} states"
    )
    warnings = [InsertWarning(code="stored_kept", message=message)] if kept else []
    return dec.model_copy(update=held), warnings


async def _stale_stances(runner: GraphPrimitives, ns: str, retired: list[dict]) -> list[dict]:
    """The newest versions of the opposite stances the given preferences retired.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param retired (list[dict]): the edge rows of the retiring preferences.
    @return (list[dict]): the newest edge row of each preference one of them retired.
    """
    gone = {edge["props"]["id"] for edge in retired}
    found: dict[str, dict] = {}
    for key in _dedup_list((e["props"]["subject_entity"], e["props"]["key"]) for e in retired):
        equals = {"subject_entity": key[0], "key": key[1]}
        fetch = partial(runner.match_edges, ns, from_label=L_PROFILE, to_label=None, equals=equals)
        for edge in await _paged(fetch):
            if _is_preference_type(edge["type"]):
                _keep_newest(found, edge)
    return [e for e in found.values() if not e["props"]["is_current"] and e["props"].get("invalidated_by") in gone]


async def reinstate_stances(runner: GraphPrimitives, ns: str, removed: list[dict], own: bool = False) -> None:
    """Make current again, under its own revision, each opposite stance one of the removed preferences retired.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param removed (list[dict]): the edge rows of the deleted preferences, or of the removed versions, read before.
    @param own (bool): only the stances a removed version retired when it was written.
    @return (None): nothing.
    """
    ends = {"is_current": True, "invalidated_at": None, "invalidated_by": None, "invalidated_known_at": None}
    stale = await _stale_stances(runner, ns, removed)
    if own:
        wrote = {(e["props"]["id"], from_iso(e["props"]["created_at"])) for e in removed}
        stale = [
            e
            for e in stale
            if (e["props"]["invalidated_by"], from_iso(e["props"].get("invalidated_known_at"))) in wrote
        ]
    rows = [(e["type"], e["from_id"], e["to_id"], {**e["props"], **ends}) for e in stale]
    await _precheck_edges(runner, ns, L_PROFILE, L_ENTITY, rows)
    if rows:
        await runner.create_edges(ns, L_PROFILE, L_ENTITY, rows)


async def _restore_stances(
    runner: GraphPrimitives,
    ns: str,
    retired: list[dict],
    support: Callable[[list[str]], Awaitable[tuple[dict[str, list[dict]], Callable[[dict], bool]]]],
    at: datetime | None,
    known: datetime,
    erased: Collection[str] = (),
) -> list[str]:
    """Bring back the opposite stances some retired or deleted preferences had superseded that are still stated.

    One comes back as a new current revision that starts when the preference that superseded it was retired, or at its
    own start when that preference was deleted or is erased.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param retired (list[dict]): the edge rows of the retired or deleted preferences, read before.
    @param support (Callable): given ids, reads their evidence rows and whether a row still counts.
    @param at (datetime | None): when the preferences were retired, or None when they were deleted.
    @param known (datetime): the timestamp of the write.
    @param erased (Collection[str]): the ids of the preferences about to be deleted for good, which no longer count as
        having held until they were retired.
    @return (list[str]): the ids of the preferences that came back.
    """
    stale = await _stale_stances(runner, ns, retired)
    if not stale:
        return []
    ids = [edge["props"]["id"] for edge in stale]
    rows, active = await support(ids)
    hand = await _written_by_hand(runner, ns, ids, rows)
    held = [e["props"] for e in retired if e["props"]["id"] not in erased]
    ends = {p["id"]: from_iso(p.get("invalidated_at")) or at for p in held} if at else {}
    restored = [
        (
            edge["type"],
            edge["from_id"],
            edge["to_id"],
            {
                **edge["props"],
                "revision": _revision(edge) + 1,
                "event_time": to_iso(
                    max(effective_time(_preference_of(edge)), ends.get(edge["props"].get("invalidated_by"), _NEVER))
                ),
                "created_at": to_iso(known),
                "is_current": True,
                "invalidated_at": None,
                "invalidated_by": None,
                "invalidated_known_at": None,
            },
        )
        for edge in stale
        if edge["props"]["id"] in hand or any(map(active, rows.get(edge["props"]["id"], [])))
    ]
    await _precheck_edges(runner, ns, L_PROFILE, L_ENTITY, restored)
    if restored:
        await schedule(runner, ns, [props for *_, props in restored])
        await runner.create_edges(ns, L_PROFILE, L_ENTITY, restored)
    return [props["id"] for *_, props in restored]


def _source_version_start(row: dict, history: list[dict[str, Any]]) -> datetime:
    """Read the effective start of a source version's most recent activation.

    @param row (dict): the stored source version.
    @param history (list[dict[str, Any]]): its decoded replacements_json.
    @return (datetime): its most recent restore time or its first effective time.
    """
    following = None
    for replacement in reversed(history):
        restored = from_iso(replacement.get("valid_until"))
        shortened = (
            restored is not None
            and following is not None
            and following["known_at"] == replacement["until"]
            and restored == from_iso(replacement["at"])
            and _parse_iso(following["at"]) <= restored
        )
        if restored is not None and not shortened:
            return restored
        following = replacement
    return _parse_iso(row.get("event_time") or row["created_at"])


def _next_version(
    rows: list[dict], keep: str, at: datetime, histories: Mapping[str, list[dict[str, Any]]]
) -> tuple[datetime, str] | None:
    """Find the version of a source that takes effect first after a time, other than the one being written.

    @param rows (list[dict]): every stored version of the source.
    @param keep (str): the version being added or restored.
    @param at (datetime): when that version takes effect.
    @param histories (Mapping[str, list[dict[str, Any]]]): each version's decoded replacements_json, by id.
    @return (tuple[datetime, str] | None): the next version's start and id, or None when none starts later.
    """
    starts = ((_source_version_start(row, histories[row["id"]]), row["id"]) for row in rows if row["id"] != keep)
    return min(((start, sid) for start, sid in starts if start > at), default=None)


async def _version_targets(runner: GraphPrimitives, ns: str, source_id: str, version: str) -> list[str]:
    """List the ids one version of a source has evidence on.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @param version (str): the source version.
    @return (list[str]): the target ids, sorted.
    """
    equals = {"source_id": source_id, "source_version": version}
    fetch = partial(runner.match_nodes, ns, L_EVIDENCE, equals=equals)
    return sorted({row["target_id"] for row in await _paged(fetch, page=_BATCH)})


async def _end_backfill(
    runner: GraphPrimitives,
    ns: str,
    source_id: str,
    keep: str,
    head: str | None,
    rows: list[dict],
    histories: Mapping[str, list[dict[str, Any]]],
    at: datetime,
    known: datetime,
    stated: list[str],
    whole: Collection[str],
) -> None:
    """End the relations of a backfilled source version, and of the version it cuts short, where their windows end.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @param keep (str): the backfilled version.
    @param head (str | None): the version that stays current, or None when none does.
    @param rows (list[dict]): every stored version of the source, as read before the backfill's marks.
    @param histories (Mapping[str, list[dict[str, Any]]]): each version's decoded replacements_json, by id.
    @param at (datetime): when the backfilled version takes effect.
    @param known (datetime): the timestamp of the write.
    @param stated (list[str]): the ids the backfilled version has evidence on.
    @param whole (Collection[str]): the ids other sources are known to state still (see lock_hubs).
    @return (None): nothing.
    """
    later = _next_version(rows, keep, at, histories)
    if later is None:
        return
    unsure = [rid for rid in stated if rid not in whole]
    support, active = await _source_support(runner, ns, source_id, head, unsure)
    retirements = []
    for rid in unsure:
        if any(map(active, support.get(rid, []))):
            continue
        edge = await runner.get_current_edge(ns, rid)
        if edge is not None and _is_relation_type(edge["type"]) and edge["props"].get("certified_at") is None:
            retirements.append((edge, later[1], later[0]))
    for row in rows:
        start, end = _source_version_start(row, histories[row["id"]]), from_iso(row.get("replaced_at"))
        if row["id"] == keep or start > at or end is None or end <= at:
            continue
        for rid in sorted(set(await _version_targets(runner, ns, source_id, row["id"])) - set(stated)):
            edge = await _newest_edge(runner, ns, rid, _is_relation_type)
            if edge is not None and edge["props"].get("invalidated_by") == row["replaced_by"]:
                retirements.append((edge, keep, at))
    await retire_relations(runner, ns, retirements, known)


def _source_backfill_marks(
    rows: list[dict], keep: str, at: datetime, known: datetime, histories: Mapping[str, list[dict[str, Any]]]
) -> list[tuple[str, dict]] | None:
    """Close a backfilled source version at the next version's effective start.

    @param rows (list[dict]): every stored version of the source.
    @param keep (str): the version being added or restored.
    @param at (datetime): when the version takes effect.
    @param known (datetime): when the graph learned about the write.
    @param histories (Mapping[str, list[dict[str, Any]]]): each version's decoded replacements_json, by id.
    @return (list[tuple[str, dict]] | None): the changed rows, or None for a write at the end of the timeline.
    """
    later = _next_version(rows, keep, at, histories)
    if later is None:
        return None
    starts = [(_source_version_start(row, histories[row["id"]]), row["id"], row) for row in rows]
    known_at = to_iso(known)
    marks = []
    for start, sid, row in starts:
        end = from_iso(row.get("replaced_at"))
        if sid == keep:
            boundary, successor = later
        elif start <= at and (end is None or at < end):
            boundary, successor = at, keep
        else:
            continue
        if end == boundary and row.get("replaced_by") == successor:
            continue
        new_end = to_iso(boundary)
        history = histories[sid]
        if end is not None:
            history[-1]["until"] = known_at
            history[-1]["valid_until"] = to_iso(at) if sid == keep else row["replaced_at"]
        history.append({"at": new_end, "by": successor, "known_at": known_at, "until": None})
        marks.append(
            (sid, {**row, "replaced_at": new_end, "replaced_by": successor, "replacements_json": _dumps(history)})
        )
    return marks


async def _drop_statements(
    runner: GraphPrimitives, ns: str, rows: Iterable[dict[str, Any]], version: str, at: datetime
) -> None:
    """Note on the records a source version keeps of some relations that it no longer states them.

    Its text is the same, so neither the version nor the record tells it apart from one that still does.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rows (Iterable[dict[str, Any]]): the evidence rows of the targets it no longer states.
    @param version (str): the source version.
    @param at (datetime): the timestamp of the write.
    @return (None): nothing.
    """
    own = [r for r in rows if r["source_version"] == version and lower(r["target_id"].partition(":")[0]) == "relation"]
    dropped = {"dropped": [to_iso(at)]}
    changed = [(r["id"], {**r, **_values_props(_add_values(evidence_values(r), dropped))}) for r in own]
    for batch in _batches(changed):
        await runner.upsert_nodes(ns, L_EVIDENCE, batch)


async def _supersede_source(
    runner: GraphPrimitives,
    ns: str,
    source_id: str,
    keep: str | None,
    by: str,
    stale: Iterable[str],
    at: datetime,
    known: datetime,
    restated: bool = False,
    was_current: bool = False,
    erased: Collection[str] = (),
) -> tuple[list[str], list[InsertWarning], list[tuple[str, dict]], SourceCounts]:
    """Retire the candidates no current evidence supports, mark every version of the source but one replaced, and
    recount the sources of each candidate and, when the kept version was replaced before or is backfilled, of each of
    its targets, as they are with the marks stored. The version marks are returned unwritten, for
    the caller to write last, and then the source count witnesses this drops.

    A relation or preference is retired at the effective time, and a decision is marked reversed. One written by hand
    stays, and a preference a retired opposite stance superseded comes back when still stated.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str): the source id.
    @param keep (str | None): the version that stays current, or None when the source is removed.
    @param by (str): the version stored as invalidated_by and replaced_by.
    @param stale (Iterable[str]): the candidate ids.
    @param at (datetime): the effective time of the retirements and replacements.
    @param known (datetime): the timestamp of the write.
    @param restated (bool): evidence from this source no longer supports a candidate, whatever its version.
    @param was_current (bool): the kept version was linked and current before recording it again.
    @param erased (Collection[str]): the ids of the preferences about to be deleted for good, which no longer count as
        having held until they were retired.
    @return (tuple[list[str], list[InsertWarning], list[tuple[str, dict]], SourceCounts]): the retired relation ids,
        one warning per decision, the version marks still to write last, and the counts to pass to keep_witnesses once
        they are written.
    """
    rows = await _version_nodes(runner, ns, source_id)
    histories = {row["id"]: _stored_json(row, "replacements_json", [], list) for row in rows}
    known_at = to_iso(known)
    historical_marks = None if keep is None or was_current else _source_backfill_marks(rows, keep, at, known, histories)
    head = keep
    if historical_marks is not None:
        head = next((row["id"] for row in rows if row["id"] != keep and row.get("replaced_by") is None), None)

    candidates = sorted(set(stale))
    returns = historical_marks is not None or any(r["id"] == keep and r.get("replaced_by") is not None for r in rows)
    revived = await _version_targets(runner, ns, source_id, keep) if keep is not None and returns else []
    whole, hubs = await lock_hubs(runner, ns, [*candidates, *revived])
    await _drop_witnesses(runner, ns, _dedup_list([*candidates, *revived]))
    unsure = [rid for rid in candidates if rid not in whole.counts]
    support, active = await _source_support(runner, ns, source_id, head, unsure, restated)
    if keep is None:
        reason = f"source {source_id} was removed"
    elif restated:
        reason = f"source {source_id} no longer states it"
    else:
        reason = f"only older versions of source {source_id} stated it"
    retired: list[str] = []
    retirements: list[tuple[dict, str, datetime]] = []
    warnings: list[InsertWarning] = []
    unstated = [rid for rid in unsure if not any(map(active, support.get(rid, [])))]
    hand = await _written_by_hand(runner, ns, unstated, support)
    unstated = [rid for rid in unstated if rid not in hand]
    traces = await _nodes_by_id(runner, ns, L_TRACE, unstated)
    stances: list[dict] = []
    ended = {"invalidated_at": to_iso(at), "invalidated_by": by, "invalidated_known_at": to_iso(known)}
    for rid in unstated:
        if rid in traces:
            if traces[rid]["status"] != "reversed":
                was = {"status": traces[rid]["status"], "at": known_at}
                history = _dumps([*_stored_json(traces[rid], "status_history_json", [], list), was])
                props = {**traces[rid], "status": "reversed", "updated_at": known_at, "status_history_json": history}
                await runner.upsert_node(ns, L_TRACE, rid, props)
                message = f"decision {rid} was marked reversed: {reason}"
                warnings.append(InsertWarning(code="fact_retired_by_source", message=message))
            continue
        edge = await runner.get_current_edge(ns, rid)
        if edge is None and rid.lower().startswith(("relation:", "preference:")):
            newest = await _newest_edge(runner, ns, rid, lambda t: _is_relation_type(t) or _is_preference_type(t))
            end = None if newest is None else from_iso(newest["props"].get("invalidated_at"))
            if any(is_hand(r) and hand_stands(r, at) for r in support.get(rid, [])):
                continue
            if newest is not None and not newest["props"]["is_current"] and end is not None and end > at:
                edge = newest
            elif (
                newest is not None and not newest["props"]["is_current"] and newest["props"].get("invalidated_by") == by
            ):
                if restated and was_current:
                    if not _is_relation_type(newest["type"]):
                        continue
                    displaced = await retired_by(runner, ns, [newest], {rid})
                    ids = [rival["props"]["id"] for rival in displaced]
                    if not ids or not await _stated_elsewhere(runner, ns, source_id, ids):
                        continue
                if _is_preference_type(newest["type"]):
                    warnings.append(
                        InsertWarning(code="fact_retired_by_source", message=f"preference {rid} was retired: {reason}")
                    )
                    stances.append(newest)
                else:
                    retired.append(rid)
                    warnings.append(
                        InsertWarning(code="fact_retired_by_source", message=f"relation {rid} was retired: {reason}")
                    )
        if edge is None:
            continue
        if _is_preference_type(edge["type"]):
            gone = _retired(edge, by, at, known)
            if edge["props"]["is_current"]:
                await schedule(runner, ns, [{"id": rid, **ended}])
                await runner.update_current_edge(ns, rid, {"is_current": False, **ended})
            else:
                rows_to_write = [(gone["type"], gone["from_id"], gone["to_id"], gone["props"])]
                await _precheck_edges(runner, ns, L_PROFILE, L_ENTITY, rows_to_write)
                await schedule(runner, ns, [gone["props"]])
                await runner.create_edges(ns, L_PROFILE, L_ENTITY, rows_to_write)
            message = f"preference {rid} was retired: {reason}"
            warnings.append(InsertWarning(code="fact_retired_by_source", message=message))
            stances.append(gone)
            continue
        if not _is_relation_type(edge["type"]):
            continue
        if edge["props"].get("certified_at") is not None:
            message = f"relation {rid} is certified, so it stays current though source {source_id} no longer states it"
            warnings.append(InsertWarning(code="certified_kept", message=message))
            continue
        retirements.append((edge, by, at))
        retired.append(rid)
        warnings.append(InsertWarning(code="fact_retired_by_source", message=f"relation {rid} was retired: {reason}"))
    await retire_relations(runner, ns, retirements, known)
    if restated and was_current:
        await _drop_statements(runner, ns, [r for rid in unsure for r in support.get(rid, [])], by, known)
    if keep is not None and historical_marks is not None:
        await _end_backfill(runner, ns, source_id, keep, head, rows, histories, at, known, revived, whole.counts.keys())
    await _restore_stances(
        runner, ns, stances, partial(_source_support, runner, ns, source_id, head, restated=restated), at, known, erased
    )
    marks = historical_marks or []
    for row in rows if historical_marks is None else []:
        history = histories[row["id"]]
        if row["id"] == keep and row.get("replaced_by") is not None:
            history[-1]["until"] = known_at
            history[-1]["valid_until"] = to_iso(at)
            marks.append(
                (row["id"], {**row, "replaced_at": None, "replaced_by": None, "replacements_json": _dumps(history)})
            )
        elif row["id"] != keep and row.get("replaced_by") is None:
            history.append({"at": to_iso(at), "by": by, "known_at": known_at, "until": None})
            mark = {"replaced_at": to_iso(at), "replaced_by": by, "replacements_json": _dumps(history)}
            marks.append((row["id"], {**finished(row), **mark}))
        elif row["id"] != keep and row.get("unfinished"):
            marks.append((row["id"], finished(row)))
    targets = _dedup_list([*candidates, *revived])
    read = {rid: support.get(rid, []) for rid in unsure}
    counted = await _restored_counts(runner, ns, source_id, targets, whole, dict(marks), read)
    await _write_source_counts(runner, ns, counted.counts)
    return retired, warnings, marks, SourceCounts({t: counted.counts[t] for t in hubs}, counted.evidence)


async def _ensure_profile(runner: GraphPrimitives, ns: str, subject_id: str, created_at: datetime) -> str:
    """Return the id of one subject's preference profile, as _ensure_profiles does.

    @param runner (GraphPrimitives): the open transaction.
    @param ns (str): namespace.
    @param subject_id (str): the subject entity's id.
    @param created_at (datetime): the creation time of a new profile.
    @return (str): the profile id.
    """
    return (await _ensure_profiles(runner, ns, [subject_id], created_at))[subject_id]


async def _ensure_profiles(
    runner: GraphPrimitives, ns: str, subjects: Iterable[str], created_at: datetime
) -> dict[str, str]:
    """Return the ids of some subjects' preference profiles, creating the missing ones.

    A profile counts as missing until its link is stored, so a retry finishes a write cut off before the links.

    @param runner (GraphPrimitives): the open transaction.
    @param ns (str): namespace.
    @param subjects (Iterable[str]): the subject entities' ids.
    @param created_at (datetime): the creation time of a new profile.
    @return (dict[str, str]): each subject's profile id.
    """
    profiles = {subject: _ids.profile_id(subject) for subject in subjects}
    wanted = _dedup_list(profiles.values())
    linked = await _edges_into(runner, ns, L_ENTITY, L_PROFILE, "to_in", wanted, type=R_HAS_PROFILE)
    held = {edge["to_id"] for edge in linked}
    new = {subject: pid for subject, pid in profiles.items() if pid not in held}
    present = await _existing(runner, ns, L_ENTITY, new)
    for subject in new:
        if subject not in present:
            raise ValidationError(
                f"preference references unknown subject entity {subject!r}",
                code="unknown_reference",
                field="subject_entity",
            )
    at = to_iso(created_at)
    rows = [(pid, {"id": pid, "ns": ns, "subject_entity": subject, "created_at": at}) for subject, pid in new.items()]
    links = [
        (R_HAS_PROFILE, subject, pid, {"ns": ns, "id": child_edge_id(R_HAS_PROFILE, pid), "revision": 1})
        for subject, pid in new.items()
    ]
    for batch in _batches(rows):
        await runner.upsert_nodes(ns, L_PROFILE, batch)
    for edges in _batches(links):
        await runner.create_edges(ns, L_ENTITY, L_PROFILE, edges)
    return profiles


async def _write_preference_version(
    runner: GraphPrimitives, ns: str, profile_id: str, value_entity: str, stance: str, props: dict, *, retire: bool
) -> Preference:
    """Write a preference version as the current one, retiring the previous current version when there is one.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param profile_id (str): the subject's profile id.
    @param value_entity (str): value entity id.
    @param stance (str): preference or disinterest.
    @param props (dict): the encoded version.
    @param retire (bool): True when an existing current version must be flipped first.
    @return (Preference): the written version.
    """
    rtype = preference_edge_type(stance)
    if retire:
        await _precheck_edges(runner, ns, L_PROFILE, L_ENTITY, [(rtype, profile_id, value_entity, props)])
        await runner.update_current_edge(ns, props["id"], {"is_current": False})
    await schedule(runner, ns, [props])
    await runner.create_edge(ns, rtype, L_PROFILE, profile_id, L_ENTITY, value_entity, props)
    return decode_preference(props, value_entity=value_entity, profile_id=profile_id, stance=stance)


async def get_preference(runner: GraphPrimitives, ns: str, pid: str, at: AsOf | None = None) -> Preference | None:
    """Fetch the current version of a preference by id.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param pid (str): preference id.
    @param at (AsOf | None): fetch the version valid at this time (see read_at) instead of the current one.
    @return (Preference | None): the current version, or None.
    """
    _ids._require_str("preference id", pid, "id")
    if at is not None and (at.scheduled is None or pid in at.scheduled):
        edges = await _typed_edge_versions(runner, ns, pid, _is_preference_type)
        if at.scheduled is not None:
            return version_as_of(map(_preference_of, edges), at)
        return next(iter(await _stances_as_of(runner, ns, edges, at)), None)
    edge = await runner.get_current_edge(ns, pid)
    if edge is None or not _is_preference_type(edge["type"]):
        return None
    return _preference_of(edge)


async def preference_exists(runner: GraphPrimitives, ns: str, pid: str) -> bool:
    """Report whether any version of a preference (not another edge type) exists.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param pid (str): preference id.
    @return (bool): True when a preference with this id exists.
    """
    return bool(await _typed_edge_versions(runner, ns, pid, _is_preference_type))


async def _key_rivals(
    runner: GraphPrimitives, ns: str, prefs: list[Preference]
) -> dict[tuple[str, str], dict[str, Preference]]:
    """Read the current preferences of the subject and key of some preferences.

    A few keys are read one by one, more keys with one read of everything those subjects prefer.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param prefs (list[Preference]): the preferences.
    @return (dict[tuple[str, str], dict[str, Preference]]): the current preferences by id, under their subject and key.
    """
    held: dict[tuple[str, str], dict[str, Preference]] = {_slot(pref): {} for pref in prefs}
    profiles = _dedup_list(pref.profile_id for pref in prefs)
    keys = _dedup_list(key for _, key in held)
    for equals in [{"key": key} for key in keys] if len(keys) <= _KEY_READS else [None]:
        edges = await _edges_into(runner, ns, L_PROFILE, None, "from_in", profiles, current_only=True, equals=equals)
        for old in (_preference_of(e) for e in edges if _is_preference_type(e["type"])):
            if _slot(old) in held:
                held[_slot(old)][old.id] = old
    return held


async def _settle_preference(
    runner: GraphPrimitives, ns: str, pref: Preference, rivals: dict[str, Preference] | None = None
) -> tuple[Preference, list[InsertWarning]]:
    """Retire the older of a newly written preference and its current opposite stance, and flag other values.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param pref (Preference): the version just written.
    @param rivals (dict[str, Preference] | None): the current preferences of its subject and key by id, updated in
        place, or None to read them.
    @return (tuple[Preference, list[InsertWarning]]): the written version, retired when an opposite stance that took
        effect later stays current, with a "preference_superseded" warning per retired preference, and one
        "preference_value_changed" warning when the subject and key hold other values with the same stance.
    """
    if rivals is None:
        rivals = (await _key_rivals(runner, ns, [pref]))[_slot(pref)]
    warnings = []
    current = [rivals[pid] for pid in sorted(rivals)]
    for old in current:
        if not _opposes(old, pref) or not pref.is_current:
            continue
        newer, older = (old, pref) if effective_time(old) > effective_time(pref) else (pref, old)
        ended = {"is_current": False, "invalidated_by": newer.id}
        times = {"invalidated_at": effective_time(newer), "invalidated_known_at": pref.created_at}
        stamps = {k: to_iso(v) for k, v in times.items()}
        await schedule(runner, ns, [{"id": older.id, **stamps}])
        await runner.update_current_edge(ns, older.id, {**ended, **stamps})
        if older is pref:
            pref = pref.model_copy(update={**ended, **times})
        else:
            del rivals[older.id]
        message = f"preference {older.id} was superseded by {newer.id}, its opposite stance on the same value"
        warnings.append(InsertWarning(code="preference_superseded", message=message))
    changed = _value_changed(pref, current)
    if pref.is_current:
        rivals[pref.id] = pref
    return pref, [*warnings, *([changed] if changed is not None else [])]


def _slot(pref: Preference) -> tuple[str, str]:
    return pref.subject_entity, pref.key


def _opposes(old: Preference, pref: Preference) -> bool:
    return old.value_entity == pref.value_entity and old.stance != pref.stance


def _value_changed(pref: Preference, rivals: Iterable[Preference]) -> InsertWarning | None:
    """Build the "preference_value_changed" warning for a current preference whose key holds other current values.

    @param pref (Preference): the preference just written.
    @param rivals (Iterable[Preference]): the current preferences of its subject and key.
    @return (InsertWarning | None): the warning, or None when no other value with its stance is current.
    """
    others = [old.id for old in rivals if old.stance == pref.stance and old.value_entity != pref.value_entity]
    if not others or not pref.is_current:
        return None
    message = (
        f"preference {pref.id} gives {pref.subject_entity} a new {pref.key!r} value {pref.value_entity}; "
        f"current preference(s) {', '.join(others)} with another value stay current"
    )
    return InsertWarning(code="preference_value_changed", message=message)


async def moved_conflicts(
    runner: GraphPrimitives,
    ns: str,
    relations: Iterable[Relation],
    preferences: Iterable[Preference],
    caps: Mapping[str, RelationCap] | None,
) -> list[InsertWarning]:
    """Report the conflicts that relations and preferences a merge moved are left in, retiring none of them.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param relations (Iterable[Relation]): the relations the merge wrote; one that is not current is skipped.
    @param preferences (Iterable[Preference]): the preferences the merge wrote; one that is not current is skipped.
    @param caps (Mapping[str, RelationCap] | None): the schema's max_count limits, or None without a schema.
    @return (list[InsertWarning]): a "contradiction" warning per relation over a max_count and per preference whose
        opposite stance is current, and the "preference_value_changed" warnings.
    """
    caps, relations, pending = caps or {}, list(relations), {p.id: p for p in preferences}
    ends: dict[tuple[str, str], list[str]] = {}
    for rel in relations:
        cap = caps.get(rel.type)
        if cap is None:
            continue
        for side, _ in cap.limits:
            for stored in cap.types:
                ends.setdefault((side, stored), []).append(rel.from_entity if side == "from" else rel.to_entity)
    rows: list[dict] = []
    for (side, stored), eids in ends.items():
        filters = {"type": stored, "current_only": True}
        rows += await _edges_into(runner, ns, L_ENTITY, L_ENTITY, f"{side}_in", _dedup_list(eids), **filters)
    current = {rel.id: rel for rel in sorted(map(_relation_of, rows), key=lambda r: r.id)}
    moved = [current.pop(rel.id) for rel in relations if rel.id in current]
    tracker = Contradictions(caps, "warn", current.values())
    warnings = [w for r in moved for w in tracker.admit(r.id, r.type, r.from_entity, r.to_entity, tracker.rank(r))]
    profiles = _dedup_list(p.profile_id for p in pending.values())
    edges = await _edges_into(runner, ns, L_PROFILE, None, "from_in", profiles, current_only=True)
    keyed: dict[tuple[str, str], list[Preference]] = {}
    for held in sorted((_preference_of(e) for e in edges if _is_preference_type(e["type"])), key=lambda p: p.id):
        keyed.setdefault((held.subject_entity, held.key), []).append(held)
    for pid, pref in list(pending.items()):
        del pending[pid]
        rivals = [old for old in keyed.get((pref.subject_entity, pref.key), []) if old.id not in pending]
        if all(old.id != pid for old in rivals):
            continue
        for old in rivals:
            if old.value_entity == pref.value_entity and old.stance != pref.stance:
                message = (
                    f"preference {pid} contradicts current preference {old.id}, its opposite stance on the same value"
                )
                warnings.append(InsertWarning(code="contradiction", message=message))
        changed = _value_changed(pref, rivals)
        warnings.extend([changed] if changed is not None else [])
    return warnings


async def recheck_value_changes(
    runner: GraphPrimitives, ns: str, preferences: Iterable[Preference], warnings: list[InsertWarning]
) -> list[InsertWarning]:
    """Build each "preference_value_changed" warning again from the values still current, after a source replacement.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param preferences (Iterable[Preference]): the preferences the insert wrote.
    @param warnings (list[InsertWarning]): the insert's warnings.
    @return (list[InsertWarning]): the warnings, each such warning naming only the other values still current, and
        dropped when none is.
    """
    mine = {p.id: p for p in preferences}
    named = [_value_changed_in(w, mine) for w in warnings]
    rivals = await _key_rivals(runner, ns, [pref for pref in named if pref is not None])
    checked = [
        w if pref is None else _value_changed(pref, rivals[_slot(pref)].values())
        for w, pref in zip(warnings, named, strict=True)
    ]
    return [w for w in checked if w is not None]


def _value_changed_in(warning: InsertWarning, preferences: Mapping[str, Preference]) -> Preference | None:
    """Find the preference a "preference_value_changed" warning is about.

    @param warning (InsertWarning): any insert warning.
    @param preferences (Mapping[str, Preference]): the preferences to look in, by id.
    @return (Preference | None): the preference, or None for another warning or a preference not given.
    """
    if warning.code != "preference_value_changed":
        return None
    text = warning.message.removeprefix("preference ")
    ids = (text[: match.start()] for match in re.finditer(" gives ", text))
    return next((preferences[pid] for pid in ids if pid in preferences), None)


def _preference_identity(pref: Preference | PreferenceInput) -> tuple[str, str, str, str]:
    """The fields that identify a preference and cannot change: subject, stance, folded key, and value.

    @param pref (Preference | PreferenceInput): a stored preference or an input to write.
    @return (tuple[str, str, str, str]): its (subject_entity, stance, key, value_entity).
    """
    return (pref.subject_entity, pref.stance, _ids.preference_key(pref.key), pref.value_entity)


def _require_same_preference(pid: str, stored: tuple[str, ...], given: tuple[str, ...]) -> None:
    """Reject a write that would change the subject, stance, key, or value of an existing preference.

    @param pid (str): the preference id.
    @param stored (tuple[str, ...]): the stored identity.
    @param given (tuple[str, ...]): the written identity.
    @return (None): nothing; raises ValidationError when they differ.
    """
    if stored != given:
        raise ValidationError(
            f"preference {pid!r} already exists with different subject/stance/key/value; "
            "these identify the preference and are immutable; create a new preference to change them",
            code="immutable_identity",
        )


async def require_preference_identities(runner: GraphPrimitives, ns: str, preferences: list[PreferenceInput]) -> None:
    """Reject conflicting preference ids before the insert writes any facts or provenance.

    An id conflicts when it is stored, or given earlier in the batch, with a different identity.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): namespace.
    @param preferences (list[PreferenceInput]): the final canonical preferences to write.
    @return (None): nothing; raises ValidationError if a preference id names a different identity.
    """
    keyed = [(p.id or _ids.preference_id(p.subject_entity, p.stance, p.key, p.value_entity), p) for p in preferences]
    stored = await _relation_versions(runner, ns, _dedup_list(pid for pid, _ in keyed), "preference")
    identities = {
        pid: _preference_identity(_preference_of(edge))
        for pid, edges in stored.items()
        for edge in edges
        if edge["props"]["is_current"]
    }
    for pid, pref in keyed:
        given = _preference_identity(pref)
        _require_same_preference(pid, identities.setdefault(pid, given), given)


async def _stands_again(runner: GraphPrimitives, ns: str, pref: Preference, source_id: str | None) -> bool:
    """Tell whether an unchanged statement of a preference its opposite stance retired makes it current again.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param pref (Preference): the retired preference.
    @param source_id (str | None): the source of an undated statement written after the retirement, or None.
    @return (bool): True when the source never stated it before, or the preference that retired it was deleted.
    """
    if source_id is not None:
        stated = {"target_id": pref.id, "source_id": source_id}
        if not await runner.match_nodes(ns, L_EVIDENCE, equals=stated, limit=1):
            return True
    return pref.invalidated_by is not None and not await preference_exists(runner, ns, pref.invalidated_by)


async def _next_preference(
    runner: GraphPrimitives,
    ns: str,
    pid: str,
    pref: PreferenceInput,
    edges: list[dict],
    claim: _Claim,
    *,
    default_event_time: datetime | None,
    created_at: datetime,
    settle: bool,
    returned: Collection[str],
    source_id: str | None,
) -> tuple[Preference | None, dict | None]:
    """Decide the version an upsert of a preference writes: merge properties, versioning on change.

    A preference an interrupted update left with no current version is written again from its newest version. One an
    opposite stance retired stays retired unless the write changes it, names an event time after its retirement, or,
    with settle, is an undated statement from a source that never stated it or finds the opposite stance deleted. One
    a replaced source retired is current again, and a reasserted one does not inherit the retired event time.
    One given a start a correction replaced keeps the corrected one (see correct_preference).

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param pid (str): the preference id.
    @param pref (PreferenceInput): preference to upsert.
    @param edges (list[dict]): every stored version of it, read under its lock.
    @param claim (_Claim): the write attempt's claim on it, taken before that read.
    @param default_event_time (datetime | None): fallback event time.
    @param created_at (datetime): timestamp.
    @param settle (bool): passed on as upsert_preferences takes it.
    @param returned (Collection[str]): passed on as upsert_preferences takes it.
    @param source_id (str | None): passed on as upsert_preferences takes it.
    @return (tuple[Preference | None, dict | None]): the newest stored version, and the encoded version to write, or
        None when the write changes nothing.
    """
    named = pref.event_time if pref.event_time is not None else default_event_time
    latest = max(edges, key=_revision, default=None)
    base = None if latest is None else _preference_of(latest)
    current = base if base is not None and base.is_current else None
    if current is not None:
        _found_current(claim)
    elif base is not None:
        _require_unshared(claim, pid, "preference")
    if base is None:
        event_time, strength, about_entity = named, pref.strength, pref.about_entity
    else:
        _require_same_preference(pid, _preference_identity(base), _preference_identity(pref))
        if named is not None and to_iso(named) != to_iso(base.event_time):
            named = base.event_time if _corrected_away(named, map(_preference_of, edges)) else named
        event_time = named if named is not None or base.invalidated_at is not None else base.event_time
        strength = base.strength if pref.strength is None else pref.strength
        about_entity = base.about_entity if pref.about_entity is None else pref.about_entity
    merged_props = _merge_props(base.properties if base is not None else None, pref.properties)
    props = encode_preference_props(
        ns=ns,
        id=pid,
        revision=1 if base is None else base.revision + 1,
        subject_entity=pref.subject_entity,
        key=_ids.preference_key(pref.key),
        about_entity=about_entity,
        strength=strength,
        properties=merged_props,
        event_time=event_time,
        created_at=created_at,
        is_current=True,
    )

    same = (
        base is not None
        and _same_strength(base.strength, strength)
        and base.about_entity == about_entity
        and _json_equal(base.properties, merged_props)
    )
    if same and current is not None and to_iso(current.event_time) == to_iso(event_time):
        return base, None
    ended = base.invalidated_at if base is not None else None
    undated = source_id if named is None and ended is not None and created_at >= ended else None
    if (
        base is not None
        and same
        and ended is not None
        and not (named is None and pid in returned)
        and not _by_source(base.invalidated_by)
        and (named is None or aware(named) <= ended)
        and not (settle and await _stands_again(runner, ns, base, undated))
    ):
        if settle and named is not None and aware(named) < ended and to_iso(named) != to_iso(base.event_time):
            props.update(
                is_current=False,
                invalidated_by=base.invalidated_by,
                invalidated_at=to_iso(ended),
                invalidated_known_at=to_iso(created_at),
            )
            return base, props
        return base, None
    return base, props


async def upsert_preferences(
    runner: GraphPrimitives,
    ns: str,
    prefs: list[PreferenceInput],
    *,
    default_event_time: datetime | None,
    created_at: datetime,
    warnings: list[InsertWarning] | None = None,
    settle: bool = True,
    returned: Collection[str] = frozenset(),
    source_id: str | None = None,
) -> list[Preference]:
    """Insert-semantics upsert of many preferences, folding the inputs that share an id into one write.

    Later properties overwrite earlier ones and keep their None values so a stored key is still removed, and a
    later strength, about_entity, or event time replaces an earlier one only when it is given. A repeated id writes
    at most one new revision, and replaying the same inputs writes none. With settle, opposite stances for the
    same subject, key, and value rank by effective time even in one insert (see _settle_preference). When the
    folded times match or both are absent, only the last stance listed is written and returned. Otherwise they are
    written in two batches, so one can settle against the other (see _stance_batches).
    They are read and written in batches, except that one with a current opposite stance is written on its own, so a
    write cut off between the two leaves at most one such pair.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param prefs (list[PreferenceInput]): preferences to upsert, in order.
    @param default_event_time (datetime | None): fallback event time.
    @param created_at (datetime): timestamp.
    @param warnings (list[InsertWarning] | None): receives the stance and value warnings.
    @param settle (bool): settle opposite stances, break time ties by input order, and warn on other values.
        Merges and unmerges turn it off.
    @param returned (Collection[str]): the ids the source states again after its current text dropped them, which come
        back even when unchanged (see returned_targets).
    @param source_id (str | None): the source that states them, or None without one.
    @return (list[Preference]): each written input's stored version, in input order, still retired when the write left
        a retired one unchanged.
    """
    folded: dict[str, PreferenceInput] = {}
    order = []
    last: dict[tuple[str, str, str], str] = {}
    for pref in prefs:
        pid = pref.id or _ids.preference_id(pref.subject_entity, pref.stance, pref.key, pref.value_entity)
        order.append(pid)
        last[(pref.subject_entity, _ids.preference_key(pref.key), pref.value_entity)] = pid
        first = folded.get(pid)
        if first is None:
            folded[pid] = pref
            continue
        named = pref.event_time if pref.event_time is not None else default_event_time
        folded[pid] = first.model_copy(
            update={
                "properties": {**_canon_props(first.properties), **_canon_props(pref.properties)},
                "event_time": first.event_time if named is None else named,
                "strength": first.strength if pref.strength is None else pref.strength,
                "about_entity": first.about_entity if pref.about_entity is None else pref.about_entity,
            }
        )
    final = {
        pid: last[(pref.subject_entity, _ids.preference_key(pref.key), pref.value_entity)]
        for pid, pref in folded.items()
    }
    leading: dict[str, PreferenceInput] = {}
    rest = folded
    if settle and any(pref.stance != folded[final[pid]].stance for pid, pref in folded.items()):
        leading, rest = await _stance_batches(runner, ns, folded, final, default_event_time)

    write = partial(
        _write_preference_batch,
        runner,
        ns,
        default_event_time=default_event_time,
        created_at=created_at,
        warnings=warnings,
        settle=settle,
        returned=returned,
        source_id=source_id,
    )
    if leading:
        await write(leading)
    stored = await write(rest)
    if leading:
        versions = await _relation_versions(runner, ns, list(leading), "preference")
        for pid, edges in versions.items():
            stored[pid] = _preference_of(max(edges, key=_revision))
        if warnings:
            warnings[:] = await recheck_value_changes(runner, ns, stored.values(), warnings)
    return [stored[pid] for pid in order if pid in stored]


async def _stance_batches(
    runner: GraphPrimitives,
    ns: str,
    folded: dict[str, PreferenceInput],
    final: Mapping[str, str],
    default_event_time: datetime | None,
) -> tuple[dict[str, PreferenceInput], dict[str, PreferenceInput]]:
    """Split the folded inputs of one insert into two batches, so opposite stances settle by the times it gives them.

    The stance listed earlier goes first. A stored preference the insert moves to an earlier time goes before its
    opposite stance instead, which then settles against that time, and one moved to a later time goes after it, so the
    opposite stance settles against the time it still had. An earlier-listed stance with the same time as the last one
    is left out, unless it moves a stored preference to an earlier time. Every profile is locked before the read.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param folded (dict[str, PreferenceInput]): folded inputs by id.
    @param final (Mapping[str, str]): for each id, the id listed last for the same subject, key, and value.
    @param default_event_time (datetime | None): fallback event time.
    @return (tuple[dict[str, PreferenceInput], dict[str, PreferenceInput]]): the inputs to write first, and the rest.
    """
    against = {pid for pid, pref in folded.items() if pref.stance != folded[final[pid]].stance}
    opposed = {final[pid] for pid in against}
    named = {pid: pref.event_time or default_event_time for pid, pref in folded.items() if final[pid] in opposed}
    await _lock_nodes(runner, ns, L_PROFILE, sorted({_ids.profile_id(p.subject_entity) for p in folded.values()}))
    back, onward = set(), set()
    for pid, edges in (await _relation_versions(runner, ns, list(named), "preference")).items():
        versions = [_preference_of(edge) for edge in edges]
        newest = max(versions, key=lambda version: version.revision)
        when = named[pid]
        if when is None or not newest.is_current or _corrected_away(when, versions):
            continue
        if aware(when) != effective_time(newest):
            (back if aware(when) < effective_time(newest) else onward).add(pid)
    rivals = {pid for pid in against if pid in back or to_iso(named[pid]) != to_iso(named[final[pid]])}
    swapped = {final[pid] for pid in rivals} & {final[pid] for pid in (back - rivals) | (onward & rivals)}
    leading: dict[str, PreferenceInput] = {}
    rest: dict[str, PreferenceInput] = {}
    for pid, pref in folded.items():
        if pid in rivals or pid not in against:
            (rest if (pid in rivals) == (final[pid] in swapped) else leading)[pid] = pref
    return leading, rest


async def _write_preference_batch(
    runner: GraphPrimitives,
    ns: str,
    kept: dict[str, PreferenceInput],
    *,
    default_event_time: datetime | None,
    created_at: datetime,
    warnings: list[InsertWarning] | None,
    settle: bool,
    returned: Collection[str],
    source_id: str | None,
) -> dict[str, Preference]:
    """Write one batch of folded preferences, settling against stances already in the graph.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param kept (dict[str, PreferenceInput]): folded inputs by id.
    @param default_event_time (datetime | None): fallback event time.
    @param created_at (datetime): timestamp.
    @param warnings (list[InsertWarning] | None): receives the stance and value warnings.
    @param settle (bool): whether to settle stances and warn on other values.
    @param returned (Collection[str]): ids the source states again.
    @param source_id (str | None): source stating the inputs.
    @return (dict[str, Preference]): stored versions by id.
    """
    refs = [eid for pref in kept.values() for eid in (pref.value_entity, pref.about_entity) if eid is not None]
    known = {None, *await _existing(runner, ns, L_ENTITY, refs)}
    for pref in kept.values():
        _validate_strength(pref.strength)
        _validate_own_id("preference", pref.id)
        if not {pref.value_entity, pref.about_entity} <= known:
            await _require_preference_refs(runner, ns, pref.value_entity, pref.about_entity)
    profiles = await _ensure_profiles(runner, ns, [pref.subject_entity for pref in kept.values()], created_at)
    claims = {pid: _take_claim(runner, ns, pid) for pid in kept}
    await _lock_nodes(runner, ns, L_PROFILE, sorted(profiles.values()))
    versions = await _relation_versions(runner, ns, list(kept), "preference")
    stored: dict[str, Preference] = {}
    retired: list[tuple[str, str, str, dict]] = []
    rows: list[tuple[str, str, str, dict]] = []
    fresh: dict[str, dict] = {}
    dated: list[tuple[str, tuple[str, str, str], Preference | None, dict]] = []
    for pid, pref in kept.items():
        edges = versions.get(pid, [])
        base, props = await _next_preference(
            runner,
            ns,
            pid,
            pref,
            edges,
            claims[pid],
            default_event_time=default_event_time,
            created_at=created_at,
            settle=settle,
            returned=returned,
            source_id=source_id,
        )
        if props is None:
            stored[pid] = cast(Preference, base)
            continue
        ends = preference_edge_type(pref.stance), profiles[pref.subject_entity], pref.value_entity
        stored[pid] = decode_preference(props, value_entity=ends[2], profile_id=ends[1], stance=pref.stance)
        if base is not None and base.is_current:
            retired.append((*ends, {**max(edges, key=_revision)["props"], "is_current": False}))
            rows.append((*ends, props))
            if settle and props.get("event_time") is not None:
                dated.append((pid, ends, base, props))
        elif not props.get("is_current", True):
            rows.append((*ends, props))
            if settle and props.get("event_time") is not None:
                dated.append((pid, ends, base, props))
        else:
            fresh[pid] = props
            if settle and props.get("event_time") is not None:
                dated.append((pid, ends, base, props))
    rivals = await _key_rivals(runner, ns, [stored[pid] for pid in fresh] if settle else [])
    for pid, pref in stored.items():
        held = rivals.get(_slot(pref))
        if pid not in fresh:
            if held is not None and pid in held:
                held[pid] = pref
            continue
        if held is not None and any(_opposes(old, pref) for old in held.values()):
            ends = pref.profile_id, pref.value_entity, pref.stance
            await _write_preference_version(runner, ns, *ends, fresh[pid], retire=False)
        else:
            rows.append((preference_edge_type(pref.stance), pref.profile_id, pref.value_entity, fresh[pid]))
        if held is not None:
            stored[pid], found = await _settle_preference(runner, ns, pref, held)
            if warnings is not None:
                warnings.extend(found)
    if rows:
        await _precheck_edges(runner, ns, L_PROFILE, L_ENTITY, [*retired, *rows])
        await schedule(runner, ns, [props for *_, props in rows])
        await runner.create_edges(ns, L_PROFILE, L_ENTITY, [*retired, *rows])
    if dated:
        await _sync_stance_intervals(runner, ns, dated, stored, created_at)
    return stored


def _payload_key(props: Mapping[str, Any]) -> tuple[Any, Any, Any]:
    return (props.get("strength"), props.get("about_entity"), props.get("properties_json"))


def _collapse_stance_events(
    ordered: list[tuple[tuple[datetime, str], tuple[str, str, dict]]],
) -> list[tuple[datetime, str, str, dict, datetime | None, str | None]]:
    """Keep stance switches and payload changes, ending each entry at the next opposite stance.

    @param ordered (list[tuple[tuple[datetime, str], tuple[str, str, dict]]]): sorted events.
    @return (list[tuple[datetime, str, str, dict, datetime | None, str | None]]): ordered interval entries.
    """
    kept: list[tuple[datetime, str, str, dict]] = []
    last_for_id: dict[str, tuple[Any, Any, Any]] = {}
    last_stance: str | None = None
    for (at, _), (gid, stance, props) in ordered:
        payload = _payload_key(props)
        if stance == last_stance and last_for_id.get(gid) == payload:
            continue
        kept.append((at, gid, stance, props))
        last_for_id[gid] = payload
        last_stance = stance
    result: list[tuple[datetime, str, str, dict, datetime | None, str | None]] = []
    for i, (start, gid, stance, props) in enumerate(kept):
        end: datetime | None = None
        next_gid: str | None = None
        for later_at, later_gid, later_stance, _ in kept[i + 1 :]:
            if later_stance != stance:
                end, next_gid = later_at, later_gid
                break
        result.append((start, gid, stance, props, end, next_gid))
    return result


def _stance_runs(
    group: Mapping[str, list[dict]],
) -> list[tuple[datetime, str, str, dict, datetime | None, str | None]]:
    """Build ordered stance entries from opposing preferences, preserving payloads and skipping corrected starts.

    @param group (Mapping[str, list[dict]]): stored edge versions keyed by preference id.
    @return (list[tuple[datetime, str, str, dict, datetime | None, str | None]]): ordered
        (start, id, stance, props, end, next_id) entries, or empty when reconciliation is not needed.
    """
    decoded = {gid: [(e, _preference_of(e)) for e in sorted(es, key=_revision)] for gid, es in group.items()}
    stances = {ver.stance for pairs in decoded.values() for _, ver in pairs}
    if len(stances) < 2:
        return []
    dated_by_stance: dict[str, set[str]] = {s: set() for s in stances}
    stamped_events: list[tuple[datetime, datetime, int, str, str, dict]] = []
    for gid, pairs in decoded.items():
        vers = [ver for _, ver in pairs]
        for edge, ver in pairs:
            if ver.event_time is not None and _corrected_away(ver.event_time, vers):
                continue
            if ver.event_time is not None:
                dated_by_stance[ver.stance].add(to_iso(ver.event_time) or "")
            stamped_events.append((ver.created_at, effective_time(ver), ver.revision, gid, ver.stance, edge["props"]))
    if min(len(dates) for dates in dated_by_stance.values()) < 2:
        return []
    points: dict[tuple[datetime, str], tuple[str, str, dict]] = {}
    for _, at, _, gid, stance, props in sorted(stamped_events, key=lambda item: (item[0], item[2])):
        for old_at, old_gid in list(points):
            if old_at == at and old_gid != gid and points[(old_at, old_gid)][1] != stance:
                del points[(old_at, old_gid)]
        points[(at, gid)] = (gid, stance, props)
    ordered = sorted(points.items(), key=lambda item: (item[0][0], item[0][1]))
    if len({at for (at, _), _ in ordered}) < 2:
        return []
    return _collapse_stance_events(ordered)


def _runs_match(
    group: Mapping[str, list[dict]],
    runs: list[tuple[datetime, str, str, dict, datetime | None, str | None]],
) -> bool:
    """Report whether stored versions already match every expected stance interval and payload.

    @param group (Mapping[str, list[dict]]): stored edge versions keyed by preference id.
    @param runs (list[tuple[datetime, str, str, dict, datetime | None, str | None]]): expected entries.
    @return (bool): True when every interval resolves to the expected ids and payloads.
    """
    decoded = {gid: [_preference_of(e) for e in es] for gid, es in group.items()}
    by_id: dict[str, list[tuple[datetime, datetime | None, dict]]] = {}
    for start, gid, _, props, end, _ in runs:
        by_id.setdefault(gid, []).append((start, end, props))
    for gid, intervals in by_id.items():
        vers = decoded[gid]
        for start, end, props in intervals:
            picked = version_as_of(vers, AsOf(start, None))
            if picked is None:
                return False
            want_props = _stored_json(props, "properties_json", {}, dict)
            if (
                not _same_strength(picked.strength, props.get("strength"))
                or picked.about_entity != props.get("about_entity")
                or not _json_equal(picked.properties, want_props)
            ):
                return False
            if end is not None and version_as_of(vers, AsOf(end, None)) is not None:
                return False
    return True


async def _load_slot_edges(
    runner: GraphPrimitives,
    ns: str,
    slots: list[tuple[str, str, str]],
) -> list[dict]:
    """Read preference edge versions only for the affected (subject, key, value) slots.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param slots (list[tuple[str, str, str]]): distinct (subject_entity, key, value_entity) triples.
    @return (list[dict]): matching preference edge rows.
    """
    edges: list[dict] = []
    if len(slots) <= _KEY_READS:
        for subj, key, val in slots:
            edges.extend(
                await _edges_into(
                    runner, ns, L_PROFILE, None, "from_in", [_ids.profile_id(subj)], to_id=val, equals={"key": key}
                )
            )
    else:
        profiles = _dedup_list(_ids.profile_id(subj) for subj, _, _ in slots)
        keys = _dedup_list(key for _, key, _ in slots)
        for equals in [{"key": key} for key in keys] if len(keys) <= _KEY_READS else [None]:
            edges.extend(await _edges_into(runner, ns, L_PROFILE, None, "from_in", profiles, equals=equals))
    wanted = set(slots)
    return [
        e
        for e in edges
        if _is_preference_type(e["type"]) and ((p := _preference_of(e)).subject_entity, p.key, p.value_entity) in wanted
    ]


async def _sync_stance_intervals(
    runner: GraphPrimitives,
    ns: str,
    dated: list[tuple[str, tuple[str, str, str], Preference | None, dict]],
    stored: dict[str, Preference],
    created_at: datetime,
) -> None:
    """Reconcile stored revisions when dated opposite stances arrive out of chronological order.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param dated (list[tuple[str, tuple[str, str, str], Preference | None, dict]]): dated preferences written.
    @param stored (dict[str, Preference]): stored versions by id, updated in place.
    @param created_at (datetime): write timestamp.
    @return (None): nothing.
    """
    slots = list(
        dict.fromkeys(
            (pref.subject_entity, pref.key, pref.value_entity)
            for pid in _dedup_list(item[0] for item in dated)
            if (pref := stored.get(pid)) is not None
        )
    )
    if not slots:
        return
    by_slot: dict[tuple[str, str, str], dict[str, list[dict]]] = {}
    for edge in await _load_slot_edges(runner, ns, slots):
        pref = _preference_of(edge)
        by_slot.setdefault((pref.subject_entity, pref.key, pref.value_entity), {}).setdefault(pref.id, []).append(edge)
    stamped = to_iso(created_at)
    retired: list[tuple[str, str, str, dict]] = []
    rows: list[tuple[str, str, str, dict]] = []
    for slot in slots:
        group = by_slot.get(slot, {})
        runs = _stance_runs(group)
        if not runs or _runs_match(group, runs):
            continue
        latest_by_id = {gid: max(edges, key=_revision) for gid, edges in group.items()}
        source_retired = {
            gid
            for gid, latest in latest_by_id.items()
            if not latest["props"].get("is_current", True) and _by_source(latest["props"].get("invalidated_by"))
        }
        revs = {gid: _revision(latest) for gid, latest in latest_by_id.items()}
        for latest in latest_by_id.values():
            if latest["props"].get("is_current"):
                ends = (latest["type"], latest["from_id"], latest["to_id"])
                retired.append((*ends, {**latest["props"], "is_current": False}))
        last_for_gid = {gid: i for i, (_, gid, *_) in enumerate(runs)}
        for i, (start, gid, _, src_props, end, next_gid) in enumerate(runs):
            latest = latest_by_id[gid]
            ends = (latest["type"], latest["from_id"], latest["to_id"])
            revs[gid] += 1
            is_last = end is None and i == last_for_gid[gid]
            if is_last and gid in source_retired:
                entry = {
                    **src_props,
                    "revision": revs[gid],
                    "event_time": to_iso(start),
                    "is_current": False,
                    "invalidated_by": latest["props"].get("invalidated_by"),
                    "invalidated_at": latest["props"].get("invalidated_at"),
                    "invalidated_known_at": latest["props"].get("invalidated_known_at"),
                    "created_at": stamped,
                }
            else:
                entry = {
                    **src_props,
                    "revision": revs[gid],
                    "event_time": to_iso(start),
                    "is_current": is_last,
                    "invalidated_by": None if end is None else next_gid,
                    "invalidated_at": None if end is None else to_iso(end),
                    "invalidated_known_at": None if end is None else stamped,
                    "created_at": stamped,
                }
            rows.append((*ends, entry))
            if is_last:
                stored[gid] = _preference_of({"type": ends[0], "from_id": ends[1], "to_id": ends[2], "props": entry})
    if rows:
        await _precheck_edges(runner, ns, L_PROFILE, L_ENTITY, [*retired, *rows])
        await schedule(runner, ns, [props for *_, props in rows])
        await runner.create_edges(ns, L_PROFILE, L_ENTITY, [*retired, *rows])


async def create_preference(
    runner: GraphPrimitives,
    ns: str,
    *,
    subject_entity: str,
    key: str,
    value_entity: str,
    id: str | None,
    stance: str,
    about_entity: str | None,
    strength: float | None,
    properties: dict[str, Any] | None,
    event_time: datetime | None,
    warnings: list[InsertWarning] | None = None,
) -> Preference:
    """Create one preference, failing if its id exists, except one an opposite stance retired is reasserted.

    The new preference settles with its current opposite stance by effective time (see _settle_preference).

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param subject_entity (str): subject entity id.
    @param key (str): preference key.
    @param value_entity (str): value entity id.
    @param id (str | None): explicit id, else derived.
    @param stance (str): preference or disinterest.
    @param about_entity (str | None): entity the preference is about.
    @param strength (float | None): strength.
    @param properties (dict[str, Any] | None): properties.
    @param event_time (datetime | None): valid time.
    @param warnings (list[InsertWarning] | None): receives the stance and value warnings.
    @return (Preference): the created preference.
    """
    _require_choice("preference stance", stance, _STANCES, attach=True)
    _validate_strength(strength)
    _require_text("preference subject_entity", subject_entity)
    _require_text("preference key", key)
    _require_text("preference value_entity", value_entity)
    subject_entity, value_entity = _ids._canonical_id(subject_entity), _ids._canonical_id(value_entity)
    about_entity = _ids._canonical_id(about_entity)
    key = _ids.preference_key(key)
    properties = _merge_props(None, _require_json_mapping("properties", properties))
    event_time = parse_time(event_time, "event_time")
    _validate_own_id("preference", id)
    pid = id or _ids.preference_id(subject_entity, stance, key, value_entity)
    await _require_preference_refs(runner, ns, value_entity, about_entity)
    created_at = now()
    props = encode_preference_props(
        ns=ns,
        id=pid,
        revision=1,
        subject_entity=subject_entity,
        key=key,
        about_entity=about_entity,
        strength=strength,
        properties=properties,
        event_time=event_time,
        created_at=created_at,
        is_current=True,
    )
    rows = [(preference_edge_type(stance), _ids.profile_id(subject_entity), value_entity, props)]
    await _precheck_edges(runner, ns, L_PROFILE, L_ENTITY, rows)
    profile_id = await _ensure_profile(runner, ns, subject_entity, created_at)
    await runner.lock_node(ns, L_PROFILE, profile_id)
    latest = await _newest_edge(runner, ns, pid, _is_preference_type)
    if latest is not None:
        if not latest["props"].get("invalidated_at"):
            raise ConflictError("Preference", pid)
        prior = _preference_of(latest)
        _require_same_preference(pid, _preference_identity(prior), (subject_entity, stance, key, value_entity))
        props["revision"] = prior.revision + 1
        cleared = dict.fromkeys(_fact_values("preference", prior.model_dump()))
        given = {**cleared, **_fact_values("preference", {**props, "properties": properties})}
        await record_evidence(runner, ns, [pid], [], created_at, {pid: _said(given, created_at, created_at)})
    written = await _write_preference_version(runner, ns, profile_id, value_entity, stance, props, retire=False)
    written, found = await _settle_preference(runner, ns, written)
    if warnings is not None:
        warnings.extend(found)
    return written


async def update_preference(
    runner: GraphPrimitives,
    ns: str,
    pid: str,
    *,
    strength: float | None,
    properties: dict[str, Any] | None,
    remove_properties: list[str],
    event_time: datetime | None,
    clear: Iterable[str] = (),
    about_dropped: bool = False,
) -> Preference:
    """Create a new version of a preference, merging properties like entities and relations.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param pid (str): preference id.
    @param strength (float | None): new strength.
    @param properties (dict[str, Any] | None): properties to merge in.
    @param remove_properties (list[str]): property keys to drop.
    @param event_time (datetime | None): new valid time.
    @param clear (Iterable[str]): fields to clear: strength, about_entity, or event_time.
    @param about_dropped (bool): True when an entity delete writes the version to drop a deleted about_entity.
    @return (Preference): the new current version, or without event_time to one whose current version takes effect
        later, the new version valid now, written alongside it.
    """
    _validate_strength(strength)
    properties = _require_json_mapping("properties", properties)
    _require_list("remove_properties", remove_properties)
    event_time = parse_time(event_time, "event_time")
    cleared = _require_clear(
        "preferences.update", clear, PREFERENCE_CLEARABLE, {"strength": strength, "event_time": event_time}
    )
    given = {
        "strength": strength,
        "properties": properties,
        "remove_properties": remove_properties or None,
        "event_time": event_time,
        "clear": cleared or None,
    }
    require_changes({k: v for k, v in given.items() if v is not None})
    current = await _lock_current(
        runner, ns, pid, "preference", get_preference, _is_preference_type, lambda pref: (L_PROFILE, pref.profile_id)
    )
    new_strength = None if "strength" in cleared else strength if strength is not None else current.strength
    new_props = _merge_props(current.properties, properties, remove_properties)
    new_event_time = None if "event_time" in cleared else event_time if event_time is not None else current.event_time
    new_about = None if "about_entity" in cleared else current.about_entity
    dated = event_time is not None or "event_time" in cleared
    now_edge = None if dated else await _valid_now(runner, ns, current)
    edits = {**(properties or {}), **dict.fromkeys(remove_properties)}
    values = _fact_values("preference", {"strength": strength, "properties": edits})
    values.update({k: None for k in _FACT_FIELDS["preference"] if k in cleared})
    if (
        current.is_current
        and now_edge is None
        and _same_strength(new_strength, current.strength)
        and new_about == current.about_entity
        and _json_equal(new_props, current.properties)
        and to_iso(new_event_time) == to_iso(current.event_time)
    ):
        await edit_hand_fact(runner, ns, pid, values, now(), current.created_at)
        return current
    created_at, shown = now(), None
    if now_edge is not None:
        was = _preference_of(now_edge)
        lead = encode_preference_props(
            ns=ns,
            id=pid,
            revision=current.revision + 1,
            subject_entity=was.subject_entity,
            key=was.key,
            about_entity=None if "about_entity" in cleared else was.about_entity,
            strength=None if "strength" in cleared else strength if strength is not None else was.strength,
            properties=_merge_props(was.properties, properties, remove_properties),
            event_time=was.event_time,
            created_at=created_at,
            is_current=False,
            about_dropped=about_dropped,
        )
        shown = await _write_preference_version(
            runner, ns, was.profile_id, was.value_entity, was.stance, lead, retire=False
        )
    props = encode_preference_props(
        ns=ns,
        id=pid,
        revision=current.revision + (1 if shown is None else 2),
        subject_entity=current.subject_entity,
        key=current.key,
        about_entity=new_about,
        strength=new_strength,
        properties=new_props,
        event_time=new_event_time,
        created_at=created_at,
        is_current=current.invalidated_at is None,
        about_dropped=about_dropped,
    )
    if current.invalidated_at is not None:
        props.update(
            invalidated_at=to_iso(current.invalidated_at),
            invalidated_by=current.invalidated_by,
            invalidated_known_at=to_iso(current.invalidated_known_at),
        )
    written = await _write_preference_version(
        runner, ns, current.profile_id, current.value_entity, current.stance, props, retire=current.is_current
    )
    await edit_hand_fact(runner, ns, pid, values, created_at, created_at)
    return shown or written


async def list_preference_versions(
    runner: GraphPrimitives, ns: str, pid: str, *, newest_first: bool
) -> list[Preference]:
    """Return every version of a preference.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param pid (str): preference id.
    @param newest_first (bool): order newest first when True.
    @return (list[Preference]): the versions.
    """
    _ids._require_str("preference id", pid, "id")
    prefs = [_preference_of(e) for e in await _typed_edge_versions(runner, ns, pid, _is_preference_type)]
    return prefs[::-1] if newest_first else prefs


async def list_preferences(
    runner: GraphPrimitives,
    ns: str,
    *,
    subject_entity: str | None,
    key: str | None,
    stance: str | None,
    skip: int,
    limit: int,
    after: str | None = None,
    at: AsOf | None = None,
) -> list[Preference]:
    """List current preferences, optionally scoped to one subject.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param subject_entity (str | None): subject entity id, or None for every subject.
    @param key (str | None): key filter.
    @param stance (str | None): preference or disinterest filter.
    @param skip (int): rows to skip.
    @param limit (int): maximum rows.
    @param after (str | None): list only preferences whose id sorts after this one, for keyset paging.
    @param at (AsOf | None): list the versions valid at this time (see read_at) instead of the current ones.
    @return (list[Preference]): the current preferences.
    """
    _require_optional_text("subject_entity filter", subject_entity)
    _require_optional_text("key filter", key)
    if stance is not None:
        _require_choice("preference stance", stance, _STANCES, attach=True)
    equals: dict[str, Any] = {}
    if subject_entity is not None:
        equals["subject_entity"] = _ids._canonical_id(subject_entity)
    if key is not None:
        equals["key"] = _ids.preference_key(key)
    etype = preference_edge_type(stance) if stance is not None else None
    fetch = partial(
        runner.match_edges,
        ns,
        from_label=L_PROFILE,
        to_label=None,
        type=etype,
        current_only=explicit(at) is None,
        equals=equals,
        id_gt=after,
    )
    if at is not None and at.scheduled is not None:

        def keep(p: Preference) -> bool:
            """Tell whether a scheduled preference matches the filters of this read.

            @param p (Preference): the scheduled version.
            @return (bool): True when it belongs on the page.
            """
            wanted = (equals.get("subject_entity"), p.subject_entity), (equals.get("key"), p.key), (stance, p.stance)
            return all(want is None or want == got for want, got in wanted)

        return await _scheduled_page(fetch, _preference_of, at, Preference, keep, skip=skip, limit=limit, after=after)
    if at is not None:
        edges = [e for e in await _paged(fetch, page=_BATCH) if _is_preference_type(e["type"])]
        return (await _stances_as_of(runner, ns, edges, at))[skip : skip + limit]
    return [_preference_of(r) for r in await fetch(skip=skip, limit=limit)]


async def delete_preference(runner: GraphPrimitives, ns: str, pid: str) -> dict[str, int]:
    """Delete a preference and all of its versions, and bring back the opposite stance it retired when still stated.

    The count leaves out a version an entity delete wrote only to drop a deleted about_entity.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param pid (str): preference id.
    @return (dict[str, int]): counts of what was removed.
    """
    _ids._require_str("preference id", pid, "id")
    versions = await _typed_edge_versions(runner, ns, pid, _is_preference_type)
    if not versions:
        raise NotFoundError("Preference", pid, namespace=ns)
    await runner.lock_node(ns, L_PROFILE, versions[0]["from_id"])
    await _delete_evidence(runner, ns, pid)
    await runner.delete_edges(ns, pid)
    support = partial(_source_support, runner, ns, "", None)
    for back in await _restore_stances(runner, ns, versions, support, None, now()):
        pref = await get_preference(runner, ns, back)
        if pref is not None:
            await _settle_preference(runner, ns, pref)
    return {**_NO_DELETES, "deleted_preference_versions": _authored_versions(versions)}


async def _read_steps(runner: GraphPrimitives, ns: str, tid: str) -> list[DecisionStep]:
    return _steps_of(await runner.child_nodes(ns, L_TRACE, tid, R_HAS_STEP, L_STEP))


def _steps_of(rows: list[dict]) -> list[DecisionStep]:
    """Decode a trace's stored step nodes into its steps, in step order.

    @param rows (list[dict]): the step nodes' properties.
    @return (list[DecisionStep]): the steps.
    """
    return [
        DecisionStep(
            order=int(r["order"]),
            relation_id=r["relation_id"],
            from_entity=r["from_entity"],
            to_entity=r["to_entity"],
        )
        for r in sorted(rows, key=lambda r: int(r["order"]))
    ]


async def get_trace(runner: GraphPrimitives, ns: str, tid: str) -> DecisionTrace | None:
    """Fetch one decision trace by id.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param tid (str): trace id.
    @return (DecisionTrace | None): the trace, or None.
    """
    _ids._require_str("decision id", tid, "id")
    props = await runner.get_node(ns, L_TRACE, tid)
    if props is None:
        return None
    return decode_trace(props, await _read_steps(runner, ns, tid))


async def reversed_by_source(runner: GraphPrimitives, ns: str, trace: DecisionTrace) -> bool:
    """Report whether a decision was last marked reversed by an edit or removal of the sources that stated it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param trace (DecisionTrace): the stored decision.
    @return (bool): True when it is reversed and was last written when a version of one of its sources was replaced.
    """
    if trace.status != "reversed":
        return False
    rows = await _nodes_where(runner, ns, L_EVIDENCE, "target_id", [trace.id])
    stated = {row.get("source_version") for row in rows}
    return any(
        from_iso(r["known_at"]) == trace.updated_at and (r["by"] == version["id"] or r["by"] not in stated)
        for version in (await _evidence_versions(runner, ns, rows)).values()
        for r in _loads(version.get("replacements_json"), [])
    )


async def get_traces(runner: GraphPrimitives, ns: str, tids: list[str]) -> list[DecisionTrace]:
    """Fetch many decision traces by id, in the order given, skipping ids with no trace.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param tids (list[str]): decision ids.
    @return (list[DecisionTrace]): the traces found.
    """
    nodes = await _nodes_by_id(runner, ns, L_TRACE, tids)
    return await decode_traces(runner, ns, [nodes[tid] for tid in tids if tid in nodes])


async def _children_of(
    runner: GraphPrimitives, ns: str, parent: str, parent_ids: list[str], etype: str, child: str
) -> dict[str, list[dict]]:
    """Read the nodes that edges of one type link to each of many nodes.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param parent (str): the parents' label.
    @param parent_ids (list[str]): the parents' node ids.
    @param etype (str): the edge type from parent to child.
    @param child (str): the children's label.
    @return (dict[str, list[dict]]): the children of each parent that has any, by its id.
    """
    many = getattr(runner, "children_of", None)
    if many is not None:
        return await many(ns, parent, parent_ids, etype, child)
    edges = await _edges_into(runner, ns, parent, child, "from_in", parent_ids, type=etype)
    nodes = await _nodes_by_id(runner, ns, child, [edge["to_id"] for edge in edges])
    children: dict[str, list[dict]] = {}
    for edge in edges:
        if edge["to_id"] in nodes:
            children.setdefault(edge["from_id"], []).append(nodes[edge["to_id"]])
    return children


async def decode_traces(runner: GraphPrimitives, ns: str, rows: list[dict[str, Any]]) -> list[DecisionTrace]:
    """Rebuild stored decision traces with their steps, in the order given, reading every trace's steps at once.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rows (list[dict[str, Any]]): the stored decision trace nodes.
    @return (list[DecisionTrace]): the traces.
    """
    tids = [row["id"] for row in rows]
    steps = await _children_of(runner, ns, L_TRACE, tids, R_HAS_STEP, L_STEP)
    return [decode_trace(row, _steps_of(steps.get(row["id"], []))) for row in rows]


async def _resolve_steps(runner: GraphPrimitives, ns: str, step_rel_ids: list[str]) -> list[DecisionStep]:
    """Resolve decision step relation ids to their latest versions, so a step can name a retired relation.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param step_rel_ids (list[str]): ordered relation ids.
    @return (list[DecisionStep]): the steps; raises ValidationError for an id with no version.
    """
    versions = await _relation_versions(runner, ns, _dedup_list(step_rel_ids))
    steps: list[DecisionStep] = []
    for order, rel_id in enumerate(step_rel_ids):
        if rel_id not in versions:
            raise ValidationError(f"decision step references unknown relation {rel_id!r}", code="unknown_reference")
        edge = max(versions[rel_id], key=_revision)
        steps.append(
            DecisionStep(order=order, relation_id=rel_id, from_entity=edge["from_id"], to_entity=edge["to_id"])
        )
    return steps


async def _trace_links_intact(runner: GraphPrimitives, ns: str, trace: DecisionTrace) -> bool:
    """Report whether a stored trace has exactly the links its fields name: actor, outcome, alternatives, step ends.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param trace (DecisionTrace): the stored trace, with its steps.
    @return (bool): True when no link is missing, extra, or repeated.
    """
    made = await _edges_into(runner, ns, L_ENTITY, L_TRACE, "to_in", [trace.id], type=R_MADE_DECISION)
    if sorted(e["from_id"] for e in made) != ([] if trace.actor_entity is None else [trace.actor_entity]):
        return False
    named = [(R_CONSIDERED, alt) for alt in trace.alternative_entities]
    if trace.outcome_entity is not None:
        named.append((R_RESULTED_IN, trace.outcome_entity))
    out = await _edges_into(runner, ns, L_TRACE, L_ENTITY, "from_in", [trace.id])
    if sorted((e["type"], e["to_id"]) for e in out) != sorted(named):
        return False
    return await _step_links_intact(runner, ns, trace)


async def _step_links_intact(runner: GraphPrimitives, ns: str, trace: DecisionTrace) -> bool:
    """Report whether the steps of a stored trace have exactly the FROM and TO links their relations name.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param trace (DecisionTrace): the stored trace, with its steps.
    @return (bool): True when no step link is missing, extra, or repeated.
    """
    sids = [_ids.step_id(trace.id, step.order) for step in trace.steps]
    ends = await _edges_into(runner, ns, L_STEP, L_ENTITY, "from_in", sids)
    expected = [
        (kind, sid, end)
        for sid, s in zip(sids, trace.steps, strict=True)
        for kind, end in ((R_FROM, s.from_entity), (R_TO, s.to_entity))
    ]
    return sorted((e["type"], e["from_id"], e["to_id"]) for e in ends) == sorted(expected)


async def _write_steps(runner: GraphPrimitives, ns: str, tid: str, steps: list[DecisionStep]) -> None:
    """Write the steps of a decision trace, the new step nodes before the stale ones are deleted.

    A linked step keeps its stored ends until its links are rewritten, so a cut-off write still names the old ends.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param tid (str): trace id.
    @param steps (list[DecisionStep]): the ordered steps to store.
    @return (None): nothing.
    """
    keyed = [(_ids.step_id(tid, step.order), step) for step in steps]
    sids = [sid for sid, _ in keyed]
    rows = [
        (
            sid,
            {
                "id": sid,
                "ns": ns,
                "relation_id": step.relation_id,
                "order": step.order,
                "from_entity": step.from_entity,
                "to_entity": step.to_entity,
            },
        )
        for sid, step in keyed
    ]
    linked = {s["id"] for s in await runner.child_nodes(ns, L_TRACE, tid, R_HAS_STEP, L_STEP)}
    await runner.upsert_nodes(ns, L_STEP, [row for row in rows if row[0] not in linked])
    await runner.create_edges(
        ns,
        L_TRACE,
        L_STEP,
        [(R_HAS_STEP, tid, sid, {"ns": ns, "order": step.order}) for sid, step in keyed if sid not in linked],
    )
    await runner.delete_nodes(ns, L_STEP, sorted(linked - set(sids)))
    stored: dict[str, list[tuple[str, str]]] = {}
    for edge in await _edges_into(runner, ns, L_STEP, L_ENTITY, "from_in", sids):
        stored.setdefault(edge["from_id"], []).append((edge["type"], edge["to_id"]))
    wanted = {sid: sorted([(R_FROM, step.from_entity), (R_TO, step.to_entity)]) for sid, step in keyed}
    stale = [sid for sid in sids if sorted(stored.get(sid, [])) != wanted[sid]]
    for sid in stale:
        if sid in stored:
            for kind in (R_FROM, R_TO):
                await runner.delete_edges_touching_by_type(ns, L_STEP, sid, kind)
    await runner.create_edges(
        ns, L_STEP, L_ENTITY, [(kind, sid, end, {"ns": ns}) for sid in stale for kind, end in wanted[sid]]
    )
    await runner.upsert_nodes(ns, L_STEP, [row for row in rows if row[0] in linked])


async def upsert_trace(
    runner: GraphPrimitives,
    ns: str,
    *,
    tid: str | None,
    title: str,
    step_rel_ids: list[str],
    actor_entity: str | None,
    summary: str | None,
    rationale: str | None,
    outcome_entity: str | None,
    alternative_entities: list[str],
    status: str,
    event_time: datetime | None,
    created_at: datetime,
    create: bool = False,
    updated_at: datetime | None = None,
    status_history: Sequence[StatusChange] = (),
) -> DecisionTrace:
    """Insert-semantics upsert of a decision trace and its structure.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param tid (str | None): explicit id, else derived.
    @param title (str): trace title.
    @param step_rel_ids (list[str]): ordered relation ids for the steps.
    @param actor_entity (str | None): actor entity id.
    @param summary (str | None): summary.
    @param rationale (str | None): rationale.
    @param outcome_entity (str | None): outcome entity id.
    @param alternative_entities (list[str]): alternative entity ids.
    @param status (str): status.
    @param event_time (datetime | None): valid time.
    @param created_at (datetime): timestamp.
    @param create (bool): raise ConflictError, after every input is checked, when the trace already exists.
    @param updated_at (datetime | None): the update time to store, or None for created_at.
    @param status_history (Sequence[StatusChange]): prior status changes to carry over when moving to a new id.
    @return (DecisionTrace): the stored trace.
    """
    _require_choice("decision status", status, _STATUSES)
    _require_text("decision title", title)
    title = _ids.normalize_text(title)
    if actor_entity is not None:
        _require_text("decision actor_entity", actor_entity)
    _require_optional_text("decision summary", summary, lines=True)
    _require_optional_text("decision rationale", rationale, lines=True)
    _require_list("decision steps", step_rel_ids)
    _require_list("alternative_entities", alternative_entities)
    event_time = parse_time(event_time, "event_time")
    await schedule(runner, ns, [{"event_time": to_iso(event_time)}])
    _validate_own_id("decision", tid)
    actor_entity, outcome_entity = _ids._canonical_id(actor_entity), _ids._canonical_id(outcome_entity)
    alternative_entities = _dedup_list(map(_ids._canonical_id, alternative_entities))
    tid = tid or _ids.decision_id(actor_entity, title)
    await _require_trace_refs(runner, ns, actor_entity, outcome_entity, alternative_entities)
    steps = await _resolve_steps(runner, ns, step_rel_ids)
    await runner.lock_node(ns, L_TRACE, tid)
    existing = await get_trace(runner, ns, tid)
    if create and existing is not None:
        raise ConflictError("DecisionTrace", tid)
    if existing is not None and (
        existing.title == title
        and existing.actor_entity == actor_entity
        and existing.summary == summary
        and existing.rationale == rationale
        and existing.status == status
        and existing.outcome_entity == outcome_entity
        and list(existing.alternative_entities) == alternative_entities
        and to_iso(existing.event_time) == to_iso(event_time)
        and existing.steps == steps
        and await _trace_links_intact(runner, ns, existing)
    ):
        return existing
    made_at = existing.created_at if existing is not None else created_at
    stamp = updated_at or created_at
    history = list(status_history if existing is None else existing.status_history)
    if existing is not None and existing.status != status:
        history.append(StatusChange(status=existing.status, at=stamp))
    props = encode_trace_props(
        ns=ns,
        id=tid,
        title=title,
        actor_entity=actor_entity,
        summary=summary,
        rationale=rationale,
        status=status,
        outcome_entity=outcome_entity,
        alternative_entities=alternative_entities,
        event_time=event_time,
        created_at=made_at,
        updated_at=stamp,
        status_history=history,
    )
    await _precheck_nodes(runner, ns, L_TRACE, [(tid, props)])
    keep_steps = existing is not None and existing.steps == steps and await _step_links_intact(runner, ns, existing)
    if existing is None:
        await runner.upsert_node(ns, L_TRACE, tid, props)
    else:
        for rtype in (R_MADE_DECISION, R_RESULTED_IN, R_CONSIDERED):
            await runner.delete_edges_touching_by_type(ns, L_TRACE, tid, rtype)
    if actor_entity is not None:
        await runner.create_edges(ns, L_ENTITY, L_TRACE, [(R_MADE_DECISION, actor_entity, tid, {"ns": ns})])
    outcome = [] if outcome_entity is None else [(R_RESULTED_IN, tid, outcome_entity, {"ns": ns})]
    considered = [(R_CONSIDERED, tid, alt, {"ns": ns}) for alt in alternative_entities]
    await runner.create_edges(ns, L_TRACE, L_ENTITY, [*outcome, *considered])
    if existing is not None:
        await runner.upsert_node(ns, L_TRACE, tid, props)
    if not keep_steps:
        await _write_steps(runner, ns, tid, steps)
    return decode_trace(props, steps)


def _require_unchosen(outcome_entity: str | None, alternative_entities: Iterable[str]) -> None:
    """Refuse a decision that lists its outcome among the alternatives it passed over.

    @param outcome_entity (str | None): the outcome entity id.
    @param alternative_entities (Iterable[str]): the alternative entity ids.
    @return (None): nothing; raises ValidationError when the outcome is also an alternative.
    """
    _require_list("alternative_entities", alternative_entities)
    outcome = _ids._canonical_id(outcome_entity)
    if outcome is not None and outcome in map(_ids._canonical_id, alternative_entities):
        raise ValidationError(
            f"alternative_entities lists the outcome_entity {outcome!r}; list only the entities not chosen",
            field="alternative_entities",
        )


async def create_trace(
    runner: GraphPrimitives,
    ns: str,
    *,
    title: str,
    steps: list[str],
    id: str | None,
    actor_entity: str | None,
    summary: str | None,
    rationale: str | None,
    outcome_entity: str | None,
    alternative_entities: list[str],
    status: str,
    event_time: datetime | None,
) -> DecisionTrace:
    """Create one decision trace, failing if its id already exists.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param title (str): trace title.
    @param steps (list[str]): ordered relation ids.
    @param id (str | None): explicit id, else derived.
    @param actor_entity (str | None): actor entity id.
    @param summary (str | None): summary.
    @param rationale (str | None): rationale.
    @param outcome_entity (str | None): outcome entity id.
    @param alternative_entities (list[str]): alternative entity ids.
    @param status (str): status.
    @param event_time (datetime | None): valid time.
    @return (DecisionTrace): the created trace.
    """
    _require_text("decision title", title)
    if actor_entity is not None:
        _require_text("decision actor_entity", actor_entity)
    _validate_own_id("decision", id)
    _require_unchosen(outcome_entity, alternative_entities)
    return await upsert_trace(
        runner,
        ns,
        tid=id,
        title=title,
        step_rel_ids=steps,
        actor_entity=actor_entity,
        summary=summary,
        rationale=rationale,
        outcome_entity=outcome_entity,
        alternative_entities=alternative_entities,
        status=status,
        event_time=event_time,
        created_at=now(),
        create=True,
    )


async def update_trace(
    runner: GraphPrimitives, ns: str, tid: str, *, clear: Iterable[str] = (), **fields: object
) -> DecisionTrace:
    """Update a decision trace, rewriting its structure; omitted fields and None keep their values.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param tid (str): trace id.
    @param clear (Iterable[str]): fields to clear: actor_entity, summary, rationale, outcome_entity, or event_time
        to None, alternative_entities or steps to [].
    @param fields (object): fields to change.
    @return (DecisionTrace): the updated trace.
    """
    check_options("decisions.update", fields, _DECISION_UPDATE_FIELDS)
    given: dict[str, Any] = {key: value for key, value in fields.items() if value is not None}
    for field in _require_clear("decisions.update", clear, DECISION_CLEARABLE, given):
        given[field] = [] if field in ("alternative_entities", "steps") else None
    require_changes(given)
    await runner.lock_node(ns, L_TRACE, tid)
    existing = await get_trace(runner, ns, tid)
    if existing is None:
        raise NotFoundError("DecisionTrace", tid, namespace=ns)
    outcome_entity = given.get("outcome_entity", existing.outcome_entity)
    alternative_entities = given.get("alternative_entities", existing.alternative_entities)
    if given.keys() & {"outcome_entity", "alternative_entities"}:
        _require_unchosen(outcome_entity, alternative_entities)
    written = await upsert_trace(
        runner,
        ns,
        tid=tid,
        title=given.get("title", existing.title),
        step_rel_ids=given["steps"] if "steps" in given else [s.relation_id for s in existing.steps],
        actor_entity=given.get("actor_entity", existing.actor_entity),
        summary=given.get("summary", existing.summary),
        rationale=given.get("rationale", existing.rationale),
        outcome_entity=outcome_entity,
        alternative_entities=alternative_entities,
        status=given.get("status", existing.status),
        event_time=given.get("event_time", existing.event_time),
        created_at=now(),
    )
    values = {k: getattr(written, k) for k in _FACT_FIELDS["decision"] if k in given}
    await edit_hand_fact(runner, ns, tid, values, written.updated_at, written.updated_at)
    return written


async def list_traces(
    runner: GraphPrimitives,
    ns: str,
    *,
    actor_entity: str | None,
    status: str | None,
    skip: int,
    limit: int,
    after: str | None = None,
) -> list[DecisionTrace]:
    """List decision traces, optionally filtered by actor and status.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param actor_entity (str | None): actor filter.
    @param status (str | None): status filter.
    @param skip (int): rows to skip.
    @param limit (int): maximum rows.
    @param after (str | None): list only traces whose id sorts after this one, for keyset paging.
    @return (list[DecisionTrace]): the traces.
    """
    _require_optional_text("actor_entity filter", actor_entity)
    _require_optional_text("status filter", status)
    equals: dict[str, Any] = {}
    if actor_entity is not None:
        equals["actor_entity"] = _ids._canonical_id(actor_entity)
    if status is not None:
        _require_choice("decision status", status, _STATUSES)
        equals["status"] = status
    rows = await runner.match_nodes(ns, L_TRACE, equals=equals, skip=skip, limit=limit, id_gt=after)
    return await decode_traces(runner, ns, rows)


async def delete_trace(runner: GraphPrimitives, ns: str, tid: str) -> dict[str, int]:
    """Delete a decision trace and its steps.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param tid (str): trace id.
    @return (dict[str, int]): counts of what was removed.
    """
    _ids._require_str("decision id", tid, "id")
    if not await _delete_traces_quietly(runner, ns, {tid: ()}):
        raise NotFoundError("DecisionTrace", tid, namespace=ns)
    await _delete_evidence(runner, ns, tid)
    return {**_NO_DELETES, "deleted_decisions": 1}


async def list_namespaces(runner: GraphPrimitives) -> list[NamespaceInfo]:
    """List the namespaces that hold entities, sources, or decisions, with what each holds by kind.

    @param runner (GraphPrimitives): graph runner.
    @return (list[NamespaceInfo]): one entry per namespace, in name order.
    """
    counts = {
        "entities": await runner.count_nodes_by_ns(L_ENTITY),
        "relations": await runner.count_edges_by_ns(L_ENTITY, L_ENTITY, current_only=True),
        "relation_history": await runner.count_edges_by_ns(L_ENTITY, L_ENTITY),
        "preferences": await runner.count_edges_by_ns(L_PROFILE, L_ENTITY, current_only=True),
        "preference_history": await runner.count_edges_by_ns(L_PROFILE, L_ENTITY),
        "decisions": await runner.count_nodes_by_ns(L_TRACE),
        "sources": await runner.count_nodes_by_ns(L_SOURCE),
        "passages": await runner.count_nodes_by_ns(L_CHUNK),
    }
    for name in ("relation", "preference"):
        current, every = counts[f"{name}s"], counts[f"{name}_history"]
        counts[f"{name}_history"] = {ns: n - current.get(ns, 0) for ns, n in every.items()}
    held = {*counts["entities"], *counts["relations"], *counts["sources"], *counts["decisions"]}
    return [
        NamespaceInfo(namespace=ns, **{name: by_ns.get(ns, 0) for name, by_ns in counts.items()}) for ns in sorted(held)
    ]


def similar_namespaces(ns: str, held: Iterable[NamespaceInfo]) -> list[str]:
    """List the namespaces holding data whose names differ from an empty one only by case or separators.

    @param ns (str): the namespace.
    @param held (Iterable[NamespaceInfo]): the namespaces that hold data, in name order.
    @return (list[str]): their names in name order, or none when ns holds data itself.
    """
    names = [n.namespace for n in held]
    if ns in names:
        return []
    folded = _NAMESPACE_SEPARATORS.sub("-", lower(ns))
    return [n for n in names if _NAMESPACE_SEPARATORS.sub("-", lower(n)) == folded]
