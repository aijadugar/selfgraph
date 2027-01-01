import inspect
import json
from collections.abc import Callable, Iterable, Iterator, Mapping
from datetime import date, datetime, timezone
from functools import cache
from types import UnionType
from typing import Annotated, Any, ClassVar, Generic, Literal, TypedDict, TypeVar, Union, cast, get_args, get_origin

from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    JsonValue,
    SecretStr,
    SerializerFunctionWrapHandler,
    SkipValidation,
    StrictBool,
    StrictFloat,
    WithJsonSchema,
    field_validator,
    model_serializer,
    model_validator,
)
from pydantic import ValidationError as PydanticValidationError

from .errors import ValidationError, WarningCode
from .ids import (
    _PROTO_KEY_ERROR,
    MAX_SAFE_INTEGER,
    _has_control,
    _is_blank,
    _reject_proto_keys,
    _require_clean_json,
    _require_json_depth,
    _require_no_control,
    _require_unit,
    _unstorable,
    canonical_entity_id,
    entity_id,
    normalize_rel_type,
    type_name,
)

__all__ = [
    "JsonValue",
    "Evidence",
    "EvidenceRecord",
    "Entity",
    "Certification",
    "Correction",
    "StatusChange",
    "Relation",
    "CorrectedRelation",
    "CorrectedPreference",
    "GraphDiff",
    "Preference",
    "DecisionStep",
    "DecisionTrace",
    "InsertResult",
    "InsertWarning",
    "SchemaViolation",
    "HeldFact",
    "Page",
    "PlanNode",
    "PlanRelation",
    "PlanFilter",
    "PlanOrder",
    "QueryPlan",
    "QueryResult",
    "DeleteResult",
    "DropNamespaceResult",
    "DecayResult",
    "PruneResult",
    "DedupeGroup",
    "DedupeResult",
    "RenameTypeResult",
    "RetypeResult",
    "MigrateAttributesResult",
    "DuplicateEntityGroup",
    "CypherResult",
    "EntityInput",
    "EvidenceInput",
    "CertificationInput",
    "RelationInput",
    "PreferenceInput",
    "DecisionTraceInput",
    "Extraction",
    "LLMConfig",
    "PromptTemplate",
    "ExtractionInstructions",
    "ExtractionPrompts",
    "ParsedDocument",
    "RetrievalSeed",
    "ScoreParts",
    "Subgraph",
    "RetrievalResult",
    "ContextData",
    "ContextEvidence",
    "ContextLabel",
    "ContextRecord",
    "RelationConflict",
    "CitationReport",
    "UnsupportedSentence",
    "SearchLink",
    "SearchPassage",
    "SearchHit",
    "SearchResult",
    "Neighbor",
    "NeighborsResult",
    "ImpactedEntity",
    "ImpactResult",
    "ChangeImpactResult",
    "PathStep",
    "PathResult",
    "Stance",
    "Status",
    "Outcome",
    "MergeRewrite",
    "MergeRecord",
    "UnmergeResult",
    "SourceDiff",
    "SyncedSource",
    "SyncResult",
    "WaitingSource",
    "SyncStatus",
    "CodeLimits",
    "CodeFile",
    "CodeTotals",
    "CodeSkip",
    "CodeNotice",
    "CodeIndexResult",
    "SourceVersion",
    "SourceInfo",
    "SourceEraseResult",
    "QuoteCheck",
    "QuoteDrift",
    "SourceRetireResult",
    "Tombstone",
    "TermCoverage",
    "MatchedValue",
    "MissingInformation",
    "AmbiguousEntity",
    "TermAmbiguity",
    "AnswerabilityReport",
    "LintIssue",
    "Readiness",
    "NamespaceInfo",
    "validation_error",
]

_KEY_SYNONYMS = {
    "entity_types": "entities",
    "node_types": "entities",
    "nodes": "entities",
    "relation_types": "relations",
    "relationship_types": "relations",
    "edge_types": "relations",
    "edges": "relations",
    "graph_name": "graph",
    "graphName": "graph",
    "query": "name",
    "subject": "from_entity",
    "predicate": "type",
    "object": "to_entity",
    "source": "from_entity",
    "target": "to_entity",
}
_KEY_CHOICES = {"limit": ("max_nodes", "k")}


_LISTED_KEYS = 8
_JSON_TYPES = {
    "string": "string",
    "int": "integer",
    "float": "number",
    "bool": "boolean",
    "list": "array",
    "tuple": "array",
    "dict": "object",
    "model": "object",
    "model_attributes": "object",
}
_BOUNDS = {
    "greater_than": ("gt", ">"),
    "greater_than_equal": ("ge", ">="),
    "less_than": ("lt", "<"),
    "less_than_equal": ("le", "<="),
}


def _edit_distance(a: str, b: str) -> int:
    """Count the single-character insertions, deletions, and substitutions that turn one string into another.

    @param a (str): the first string.
    @param b (str): the second string.
    @return (int): the Levenshtein distance.
    """
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def suggest_key(key: str, valid: list[str], max_edits: int = 2) -> str | None:
    """Pick the valid key closest to an unknown one: a synonym, a key_ prefix, the nearest in max_edits, or a _key end.

    @param key (str): the unknown key.
    @param valid (list[str]): the accepted keys in declared order.
    @param max_edits (int): the most edits a suggestion may be away.
    @return (str | None): the suggestion, or None when nothing is close.
    """
    synonym = _KEY_SYNONYMS.get(key)
    if synonym is not None and synonym in valid:
        return synonym
    best = next((candidate for candidate in valid if candidate.startswith(f"{key}_")), None)
    if best is not None:
        return best
    limit = min(max_edits, len(key) - 1)
    for candidate in valid:
        if abs(len(key) - len(candidate)) > limit:
            continue
        distance = _edit_distance(key, candidate)
        if distance <= limit:
            best, limit = candidate, distance - 1
    if best is None:
        best = next((candidate for candidate in valid if candidate.endswith(f"_{key}")), None)
    return best


def did_you_mean(suggestion: str | None) -> str:
    """The suffix that offers a suggested name, or "" without one.

    @param suggestion (str | None): the suggested name.
    @return (str): the suffix, such as "; did you mean 'name'?".
    """
    return f"; did you mean {suggestion!r}?" if suggestion else ""


def key_hint(key: str, valid: list[str], noun: str = "keys") -> str:
    """The suffix of an unknown-key error: the closest valid key, and every valid key when there are few.

    @param key (str): the unknown key.
    @param valid (list[str]): the accepted keys in declared order.
    @param noun (str): what the keys are called in the list, such as "keys" or "options".
    @return (str): the suffix, such as "; did you mean 'name'? (valid keys: id, type, name)", or "".
    """
    choices = [name for name in _KEY_CHOICES.get(key, ()) if name in valid]
    hint = f"; did you mean {' or '.join(map(repr, choices))}?" if choices else did_you_mean(suggest_key(key, valid))
    if 0 < len(valid) <= _LISTED_KEYS:
        hint += f" (valid {noun}: {', '.join(valid)})"
    return hint


_C = TypeVar("_C", bound=type)


class _NoOptions(TypedDict):
    pass


def tool_signatures(cls: _C) -> _C:
    """Hide an empty **options from each public method's runtime signature, so a tool built from it sees real arguments.

    @param cls (type): the class whose methods to fix in place.
    @return (type): the same class.
    """
    for name, fn in vars(cls).items():
        if not name.startswith("_") and inspect.isfunction(fn):
            sig = inspect.signature(fn, eval_str=True)
            params = [p for p in sig.parameters.values() if get_args(p.annotation) != (_NoOptions,)]
            if len(params) < len(sig.parameters):
                fn.__signature__ = sig.replace(parameters=params)  # type: ignore[attr-defined]
    return cls


def check_options(method: str, given: Iterable[str], allowed: Iterable[str]) -> None:
    """Reject option names a method does not accept, naming the first unknown one and the closest accepted one.

    @param method (str): the method the options belong to, for the message.
    @param given (Iterable[str]): the option names the caller passed.
    @param allowed (Iterable[str]): the accepted names in declared order.
    @return (None): nothing; raises ValidationError on an unknown name.
    """
    accepted = list(allowed)
    unknown = sorted(str(k) for k in given if k not in accepted)
    if unknown:
        raise ValidationError(
            f"unknown option {unknown[0]!r} for {method}{key_hint(unknown[0], accepted, 'options')}",
            code="unknown_key",
            field=unknown[0],
        )


def _nested_input(annotation: object) -> "tuple[type[InputModel] | None, bool]":
    """Find the input model a field holds, directly or as a list, through optional unions.

    @param annotation (object): the field annotation.
    @return (tuple[type[InputModel] | None, bool]): the model, or None, and whether the field is a list of it.
    """
    origin = get_origin(annotation)
    if origin in (Union, UnionType):
        for arg in get_args(annotation):
            model, many = _nested_input(arg)
            if model is not None:
                return model, many
        return None, False
    if origin is list:
        model, _ = _nested_input(get_args(annotation)[0])
        return model, model is not None
    if isinstance(annotation, type) and issubclass(annotation, InputModel):
        return annotation, False
    return None, False


@cache
def _input_fields(model: "type[InputModel]") -> "tuple[dict[str, Any], tuple[tuple[str, type[InputModel], bool], ...]]":
    """Build an input model's accepted keys and its nested input fields once per model class.

    @param model (type[InputModel]): the input model.
    @return (tuple[dict[str, Any], tuple[tuple[str, type[InputModel], bool], ...]]): each accepted key, alias or
        name, to its field, in declared order, and the (key, nested model, is list) of each field holding a model.
    """
    fields: dict[str, Any] = {field.alias or name: field for name, field in model.model_fields.items()}
    fields.update(model.model_fields)
    nested = ((key, *_nested_input(field.annotation)) for key, field in fields.items())
    return fields, tuple((key, sub, many) for key, sub, many in nested if sub is not None)


def _unknown_keys(model: "type[InputModel]", value: object, path: str = "") -> list[tuple[str, str, list[str]]]:
    """Walk raw input against an input model and collect every unknown key, depth first in declared order.

    @param model (type[InputModel]): the model the value should match.
    @param value (object): the raw input.
    @param path (str): the location of the value inside the input, such as "entities[0]".
    @return (list[tuple[str, str, list[str]]]): the (path, key, accepted keys) of each unknown key.
    """
    if not isinstance(value, Mapping):
        return []
    fields, nested_fields = _input_fields(model)
    found = [(path, str(k), list(fields)) for k in sorted(str(k) for k in value if k not in fields)]
    for key, nested, many in nested_fields:
        if key not in value:
            continue
        items = value[key] if many else [value[key]]
        if many and not isinstance(items, list | tuple):
            continue
        for i, item in enumerate(items):
            at = f"{path}.{key}" if path else key
            found += _unknown_keys(nested, item, f"{at}[{i}]" if many else at)
    return found


def _unknown_key(model: "type[InputModel]", value: object, label: str) -> ValidationError | None:
    """Report the unknown keys of raw input in one error at the first of them, listing up to eight more by path.

    @param model (type[InputModel]): the model the value should match.
    @param value (object): the raw input.
    @param label (str): what the input is, for the message.
    @return (ValidationError | None): the error, or None when every key is known.
    """
    found = _unknown_keys(model, value)
    if not found:
        return None
    path, key, valid = found[0]
    where = f"{label}.{path}" if path else label
    message = f"unknown key {key!r} in {where}{key_hint(key, valid)}"
    more = [f"{at}.{name}" if at else name for at, name, _ in found[1:]]
    if more:
        rest = len(more) - _LISTED_KEYS
        message += f"; also unknown: {', '.join(more[:_LISTED_KEYS])}" + (f" and {rest} more" if rest > 0 else "")
    return ValidationError(message, code="unknown_key", field=f"{path}.{key}" if path else key)


def _check(
    check: Callable[[str, Any], None], label: str, *fields: str, mode: Literal["before", "after"] = "after"
) -> object:
    """Build a pydantic field validator that runs a label-taking check and passes the value through.

    @param check (Callable[[str, Any], None]): the check, raising ValidationError on a bad value.
    @param label (str): the field label for the error message.
    @param fields (str): the fields to validate.
    @param mode (Literal["before", "after"]): run the check on the raw input or on the parsed value.
    @return (object): the field validator.
    """

    def run(cls: type, value: object) -> object:
        check(label, value)
        return value

    return field_validator(*fields, mode=mode)(run)


class InputModel(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    input_label: ClassVar[str] = "input"

    @model_validator(mode="before")
    @classmethod
    def _reject_unknown_keys(cls, data: object) -> object:
        found = _unknown_key(cls, data, cls.input_label)
        if found:
            raise found
        return data


class TopInputModel(InputModel):
    def __init__(self, /, **data: object) -> None:
        """Validate keyword fields, raising SelfGraph's ValidationError with one "path: message" line per issue.

        Only top-level inputs override __init__: pydantic calls a custom __init__ for nested models too, which
        would cut the path of an error inside them.

        @param data (object): the model fields.
        """
        try:
            super().__init__(**data)
        except PydanticValidationError as exc:
            raise validation_error(f"invalid {self.input_label}", exc) from None


M = TypeVar("M", bound=BaseModel)


def _entity_error(exc: ValidationError, index: int, kind: object, name: object) -> ValidationError:
    """Locate a facts error without printing the full entity.

    @param exc (ValidationError): the original failure.
    @param index (int): zero-based position in the batch.
    @param kind (object): supplied entity type.
    @param name (object): supplied entity name.
    @return (ValidationError): the failure with a bounded identity preview.
    """
    from ._redact import Redactor

    redactor = Redactor()
    parts = []
    for value in (kind, name):
        text = redactor.mask(value)[0] if isinstance(value, str) else "?"
        parts.append(repr(text[:40] + ("..." if len(text) > 40 else "")))
    return ValidationError(f"{exc} (type={parts[0]}, name={parts[1]})", code=exc.code, field=f"entities[{index}]")


def as_input(model: type[M], value: object, what: str) -> M | None:
    """Coerce an input argument: a model instance passes through, a mapping is validated, None stays None.

    A mapping with a non-string top-level key cannot be expanded into ``**data`` at all: Python raises a bare
    TypeError before any validator runs, so the coded error a bad key one level down gets never happens there.
    That check runs here, on the raw mapping, because it is the last place that can still see the key.

    @param model (type[M]): the input model.
    @param value (object): the argument.
    @param what (str): a label for the error message.
    @return (M | None): the model instance, or None.
    """
    if value is None or isinstance(value, model):
        return value
    if isinstance(value, Mapping):
        not_string = sorted(repr(k) for k in value if not isinstance(k, str))
        if not_string:
            label = getattr(model, "input_label", what)
            raise ValidationError(
                f"unknown key {not_string[0]} in {label}; keys must be strings",
                code="unknown_key",
                field=not_string[0],
            )
    try:
        return model.model_validate(value)
    except PydanticValidationError as exc:
        raise validation_error(f"invalid {what}", exc) from None
    except ValidationError as exc:
        if exc.field is not None or str(exc) == _PROTO_KEY_ERROR:
            raise
        if model is Extraction and what == "facts" and isinstance(value, Mapping):
            entities = value.get("entities")
            if isinstance(entities, list | tuple):
                for i, raw in enumerate(entities):
                    if not isinstance(raw, Mapping):
                        continue
                    try:
                        EntityInput.model_validate(raw)
                    except PydanticValidationError:
                        continue
                    except ValidationError as item:
                        if str(item) == str(exc):
                            raise _entity_error(exc, i, raw.get("type"), raw.get("name")) from None
                        break
        raise


def _issue_message(err: Mapping[str, Any]) -> str:
    """Describe one pydantic error in the wording the TypeScript port uses for the same zod issue.

    @param err (Mapping[str, Any]): one entry of a pydantic ValidationError's errors().
    @return (str): the message, such as "field required" or "expected string".
    """
    kind, ctx = err["type"], err.get("ctx") or {}
    if kind == "invalid-json-value" and isinstance(err.get("input"), date):
        return "cannot hold Date values; use an ISO 8601 string"
    if not err["loc"] and kind in ("model_type", "dict_type") and isinstance(err.get("input"), str):
        return "expected object, got a string; parse the JSON first"
    if kind == "int_from_float":
        return "expected integer"
    if kind == "missing":
        return "field required"
    base = kind.removesuffix("_type").removesuffix("_parsing")
    if base != kind and base in _JSON_TYPES:
        return f"expected {_JSON_TYPES[base]}"
    if kind == "literal_error" and "expected" in ctx:
        return f"expected {ctx['expected']}"
    key, op = _BOUNDS.get(kind, ("", ""))
    if key in ctx:
        bound = ctx[key]
        return f"must be {op} {int(bound) if isinstance(bound, float) and bound.is_integer() else bound}"
    msg = str(err["msg"]).removeprefix("Value error, ")
    return msg[:1].lower() + msg[1:]


def _issue_path(err: Mapping[str, Any]) -> str:
    """Render one pydantic error's location as entities[0].name.

    @param err (Mapping[str, Any]): one entry of a pydantic ValidationError's errors().
    @return (str): the path, or "" at the root.
    """
    path = ""
    for part in err["loc"]:
        if isinstance(part, int) and not isinstance(part, bool):
            path += f"[{part}]"
        else:
            path += f".{part}" if path else str(part)
    return path


def issue_line(err: Mapping[str, Any]) -> str:
    """Format one pydantic error as an "entities[0].name: message" line, or the message alone at the root.

    @param err (Mapping[str, Any]): one entry of a pydantic ValidationError's errors().
    @return (str): the line.
    """
    path = _issue_path(err)
    message = _issue_message(err)
    return f"{path}: {message}" if path else message


def _input_loc(loc: tuple[Any, ...]) -> tuple[Any, ...]:
    """Drop the dict and list tags pydantic puts before every key and index inside a JSON value.

    @param loc (tuple[Any, ...]): the pydantic error location.
    @return (tuple[Any, ...]): the location as keys and indexes of the input.
    """
    for start in range(len(loc) % 2, len(loc), 2):
        if all(part in ("dict", "list") for part in loc[start::2]):
            return (*loc[:start], *loc[start + 1 :: 2])
    return loc


def validation_error(head: str, exc: PydanticValidationError) -> ValidationError:
    """Turn a pydantic ValidationError into SelfGraph's, one "path: message" line per issue, at the first issue's field.

    One issue stays inline after the heading; several go on indented lines.

    @param head (str): what failed, such as "invalid facts".
    @param exc (PydanticValidationError): the error.
    @return (ValidationError): the error.
    """
    issues = [{**err, "loc": _input_loc(err["loc"])} for err in exc.errors()]
    lines = [issue_line(err) for err in issues]
    message = f"{head}: {lines[0]}" if len(lines) == 1 else head + ":" + "".join(f"\n  {line}" for line in lines)
    return ValidationError(message, field=_issue_path(issues[0]) or None)


T = TypeVar("T")

Stance = Literal["preference", "disinterest"]
Status = Literal["active", "completed", "reversed"]
Outcome = Literal["created", "updated", "unchanged"]
QuoteAlignment = Literal["exact", "normalized"]


class Evidence(BaseModel):
    source_id: str = Field(description="The source the fact was read from.")
    source_version: str = Field(description="The source version the fact was read from.")
    chunk_id: str | None = Field(default=None, description="The chunk of that source version, when it was split.")
    quote: str | None = Field(default=None, description="The text that states the fact.")
    start_offset: int | None = Field(
        default=None,
        description="Where the quote starts, in characters into the source text as stored, after any masking.",
    )
    end_offset: int | None = Field(
        default=None,
        description="Where the quote ends, in characters into the source text as stored, after any masking.",
    )
    confidence: float | None = Field(default=None, description="How sure the extractor was, from 0 to 1.")
    alignment: QuoteAlignment | None = Field(
        default=None,
        description="How the quote matched the source text: exact, normalized when only case or whitespace differed, "
        "or null when it was not checked.",
    )


class EvidenceRecord(Evidence):
    is_current: bool = Field(
        description="False once the source was retired or its text replaced, so it no longer states the fact."
    )


class _ShortRepr(BaseModel):
    def __repr_args__(self) -> Any:
        """Name only the fields set away from their default, so a record read back shows no empty write fields.

        @return (Any): the (name, value) pairs repr and str print.
        """
        for name, info in type(self).model_fields.items():
            value = getattr(self, name)
            if info.repr and (info.is_required() or value != info.get_default(call_default_factory=True)):
                yield name, value


_Code = SkipValidation[Annotated[WarningCode, WithJsonSchema({"type": "string"})]]


class InsertWarning(BaseModel):
    code: _Code = Field(description="The warning code; docs/errors.md has a section for each.")
    message: str = Field(description="What happened, naming the ids involved.")
    source_id: str | None = Field(default=None, description="The source the warning is about, if any.")
    chunk_id: str | None = Field(default=None, description="The chunk the warning is about, if any.")
    merge_id: str | None = Field(default=None, description="The merge record to pass to unmerge, for entity_merged.")


class SchemaViolation(BaseModel):
    code: _Code = Field(description="The warning code the write would raise in warn mode.")
    message: str = Field(description="The same text as the warning.")
    item: str = Field(
        description="The entity or relation id, from -TYPE-> to for a relation without one, or the type to rename."
    )
    property: str | None = Field(default=None, description="The property at fault, if any.")
    value: JsonValue = Field(
        default=None,
        description="What the item has: the property value, the unknown type, the endpoint id, or the relation count.",
    )


class Entity(_ShortRepr):
    warnings: list[InsertWarning] = Field(
        default_factory=list, description="Warnings this write call raised; empty when the record is read back."
    )
    outcome: Outcome | None = Field(
        default=None, description="What this write did to the record; null when the record is read back."
    )
    id: str = Field(description="The deterministic id, type:name in slug form.")
    type: str = Field(description="The entity type, the schema's name when one matches.")
    name: str = Field(description="The display name.")
    aliases: list[str] = Field(default_factory=list, description="Other names the entity is known by.")
    external_ids: dict[str, str] = Field(default_factory=dict, description="Ids in other systems, by system name.")
    properties: dict[str, JsonValue] = Field(default_factory=dict, description="Stored properties, as JSON values.")
    source_count: int = Field(default=0, description="How many distinct sources mention the entity.")
    created_at: datetime = Field(description="When the entity was first stored.")
    updated_at: datetime = Field(description="When the entity was last written.")
    relevance: float | None = Field(
        default=None, description="The last stored relevance score; null until maintenance decay runs."
    )
    relevance_at: datetime | None = Field(default=None, description="When relevance was stored.")
    placeholder: bool = Field(default=False, description="True when stored only because a fact referenced it.")


class Certification(BaseModel):
    by: str = Field(description="Who certified the relation.")
    at: datetime = Field(description="When the certification took effect.")
    until: datetime | None = Field(default=None, description="When the certification ended; null while it is in force.")
    note: str | None = Field(default=None, description="Why the relation was certified, if a reason was given.")


class Correction(BaseModel):
    event_time: datetime | None = Field(default=None, description="The event time the version had before.")
    at: datetime = Field(description="When the correction was written.")


class StatusChange(BaseModel):
    status: Status = Field(description="The status the decision had before.")
    at: datetime = Field(description="When the new status was written.")


EndReason = Literal["ended", "superseded", "judge", "source"]


class Relation(_ShortRepr):
    warnings: list[InsertWarning] = Field(
        default_factory=list, description="Warnings this write call raised; empty when the record is read back."
    )
    outcome: Outcome | None = Field(
        default=None, description="What this write did to the record; null when the record is read back."
    )
    id: str = Field(description="The deterministic id, the same for every version.")
    revision: int = Field(description="The version number, from 1.")
    from_entity: str = Field(description="The id of the entity the relation starts at.")
    type: str = Field(description="The relation type in UPPER_SNAKE form.")
    to_entity: str = Field(description="The id of the entity the relation ends at.")
    properties: dict[str, JsonValue] = Field(default_factory=dict, description="Stored properties, as JSON values.")
    event_time: datetime | None = Field(default=None, description="When the fact became true in the world, if known.")
    created_at: datetime = Field(description="When this version was stored.")
    is_current: bool = Field(description="True for the version in force now.")
    source_count: int = Field(default=0, description="How many distinct sources state the relation.")
    invalidated_at: datetime | None = Field(
        default=None, description="When this version stopped being true; null while current."
    )
    invalidated_by: str | None = Field(default=None, description="The version id that replaced this one.")
    invalidated_known_at: datetime | None = Field(default=None, description="When the retirement was written.")
    invalidated_reason: EndReason | None = Field(
        default=None,
        description=(
            "Why this version was retired: ended by hand, superseded by a rival, retired by the LLM judge, or no "
            "longer stated by its source; null while not retired."
        ),
    )
    relevance: float | None = Field(
        default=None, description="The last stored relevance score; null until maintenance decay runs."
    )
    relevance_at: datetime | None = Field(default=None, description="When relevance was stored.")
    certified_at: datetime | None = Field(default=None, description="When the version was last certified as verified.")
    certified_by: str | None = Field(default=None, description="Who last certified the version.")
    certifications: list[Certification] = Field(
        default_factory=list, description="Every certification of this version, oldest first."
    )
    corrections: list[Correction] = Field(
        default_factory=list, description="Earlier event times this version had, oldest first."
    )


class PropertyChange(BaseModel):
    old: JsonValue = Field(default=None, description="The value before, or null when the key was not set.")
    new: JsonValue = Field(default=None, description="The value after, or null when the key was removed.")


class RevisedRelation(Relation):
    changes: dict[str, PropertyChange] | None = Field(
        default=None,
        description="Each property key whose value differs from the previous revision; null when that is not stored.",
    )


class CorrectedRelation(BaseModel):
    relation: Relation = Field(description="The corrected version.")
    changed: list[str] = Field(
        default_factory=list, description="The ids of relations whose validity the correction changed."
    )


class Preference(_ShortRepr):
    warnings: list[InsertWarning] = Field(
        default_factory=list, description="Warnings this write call raised; empty when the record is read back."
    )
    outcome: Outcome | None = Field(
        default=None, description="What this write did to the record; null when the record is read back."
    )
    id: str = Field(description="The deterministic id, the same for every version.")
    revision: int = Field(description="The version number, from 1.")
    profile_id: str = Field(description="The id of the subject's preference profile.")
    subject_entity: str = Field(description="The id of the entity that holds the preference.")
    stance: Stance = Field(description="preference or disinterest.")
    key: str = Field(description="What the preference is about, such as database.")
    value_entity: str = Field(description="The id of the entity preferred or not.")
    about_entity: str | None = Field(
        default=None, description="The id of an entity that scopes the preference, if any."
    )
    strength: float | None = Field(default=None, description="How strong the preference is, from 0 to 1.")
    properties: dict[str, JsonValue] = Field(default_factory=dict, description="Stored properties, as JSON values.")
    event_time: datetime | None = Field(
        default=None, description="When the preference became true in the world, if known."
    )
    created_at: datetime = Field(description="When this version was stored.")
    is_current: bool = Field(description="True for the version in force now.")
    invalidated_at: datetime | None = Field(
        default=None, description="When this version stopped being true; null while current."
    )
    invalidated_by: str | None = Field(default=None, description="The version id that replaced this one.")
    invalidated_known_at: datetime | None = Field(default=None, description="When the retirement was written.")
    invalidated_reason: EndReason | None = Field(
        default=None,
        description=(
            "Why this version was retired: ended by hand, superseded by a rival, retired by the LLM judge, or no "
            "longer stated by its source; null while not retired."
        ),
    )
    corrections: list[Correction] = Field(
        default_factory=list, description="Earlier event times this version had, oldest first."
    )


class RevisedPreference(Preference):
    changes: dict[str, PropertyChange] | None = Field(
        default=None,
        description="Each property key whose value differs from the previous revision; null when that is not stored.",
    )


class CorrectedPreference(BaseModel):
    preference: Preference = Field(description="The corrected version.")
    changed: list[str] = Field(
        default_factory=list, description="The ids of preferences whose validity the correction changed."
    )


class DecisionStep(BaseModel):
    order: int = Field(description="The step's position in the trace, from 0.")
    relation_id: str = Field(description="The id of the relation the step follows.")
    from_entity: str = Field(description="The id of the relation's start entity.")
    to_entity: str = Field(description="The id of the relation's end entity.")


class DecisionTrace(_ShortRepr):
    warnings: list[InsertWarning] = Field(
        default_factory=list, description="Warnings this write call raised; empty when the record is read back."
    )
    outcome: Outcome | None = Field(
        default=None, description="What this write did to the record; null when the record is read back."
    )
    id: str = Field(description="The deterministic id, from the actor and title.")
    actor_entity: str | None = Field(default=None, description="The id of the entity that made the decision.")
    title: str = Field(description="A short name for the decision.")
    summary: str | None = Field(default=None, description="What was decided.")
    rationale: str | None = Field(default=None, description="Why it was decided.")
    status: Status = Field(description="active, completed, or reversed.")
    outcome_entity: str | None = Field(default=None, description="The id of the entity the decision chose.")
    alternative_entities: list[str] = Field(
        default_factory=list, description="The ids of the entities it considered and passed over."
    )
    steps: list[DecisionStep] = Field(
        default_factory=list, description="The relations the reasoning followed, in order."
    )
    event_time: datetime | None = Field(default=None, description="When the decision was made, if known.")
    created_at: datetime = Field(description="When the decision was first stored.")
    updated_at: datetime = Field(description="When the decision was last written.")
    status_history: list[StatusChange] = Field(
        default_factory=list, description="The statuses the decision had before, oldest first, with when each changed."
    )


class MergeRewrite(BaseModel):
    kind: Literal["relation", "preference", "decision"] = Field(description="relation, preference, or decision.")
    id: str = Field(description="The id of the record after the rewrite.")
    original: dict[str, JsonValue] = Field(default_factory=dict, description="The record before the merge.")
    rewritten: dict[str, JsonValue] = Field(default_factory=dict, description="The record as the merge wrote it.")
    existed: bool = Field(default=False, description="True when the rewritten id was already stored before the merge.")
    dropped: bool = Field(default=False, description="True when the relation became a self-loop and was dropped.")
    evidence: list[Evidence] = Field(
        default_factory=list,
        description="The evidence of a dropped relation, or of a decision that moved, kept so unmerge restores it.",
    )
    evidence_via: list[list[str]] = Field(
        default_factory=list,
        description="For each evidence row, the merges that carried it; empty when all were direct.",
    )
    retired: bool = Field(
        default=False,
        description="True when the relation had no current version and moved with every version and its evidence.",
    )
    carried: list[dict[str, JsonValue]] = Field(
        default_factory=list,
        description="For a retired record, each version the merge moved: its revision, creation time and ends.",
    )


class MergeRecord(BaseModel):
    id: str = Field(description="The merge id to pass to unmerge.")
    survivor_id: str = Field(description="The id of the entity that was kept.")
    absorbed_id: str = Field(description="The id of the entity merged into it.")
    absorbed: dict[str, JsonValue] = Field(
        default_factory=dict, description="The absorbed entity's input, restored by unmerge."
    )
    reason: str = Field(description="Why the entities matched, such as alias.")
    confidence: float = Field(description="How sure the resolver was, from 0 to 1.")
    matched: list[str] = Field(
        default_factory=list,
        description="The two names or aliases, the external id, or the id that matched; empty for a manual merge.",
    )
    note: str | None = Field(default=None, description="Why the merge was made by hand, as given to entities.merge.")
    actor: str | None = Field(default=None, description="Who made the merge by hand, as given to entities.merge.")
    source_id: str | None = Field(default=None, description="The first source that caused the merge.")
    source_ids: list[str] = Field(default_factory=list, description="Every source that caused the merge.")
    added_aliases: list[str] = Field(default_factory=list, description="The aliases the merge added to the survivor.")
    replaced_aliases: list[str] = Field(
        default_factory=list, description="The survivor's aliases the merge respelled with a capital letter."
    )
    added_external_ids: list[str] = Field(
        default_factory=list, description="The external id keys the merge added to the survivor."
    )
    added_properties: list[str] = Field(
        default_factory=list, description="The property keys the merge added to the survivor."
    )
    rewrites: list[MergeRewrite] = Field(
        default_factory=list, description="Each relation, preference, and decision the merge moved."
    )
    created_at: datetime = Field(description="When the merge was stored.")
    reverted_at: datetime | None = Field(default=None, description="When the merge was undone; null while it is live.")


class SourceDiff(BaseModel):
    kept: list[str] = Field(default_factory=list, description="Relation ids both the old and new source text state.")
    added: list[str] = Field(default_factory=list, description="Relation ids only the new source text states.")
    retired: list[str] = Field(
        default_factory=list, description="Relation ids only older versions stated, now retired."
    )


class SourceVersion(BaseModel):
    id: str
    source_id: str
    media_type: str
    metadata: dict[str, JsonValue] = Field(default_factory=dict)
    event_time: datetime | None = None
    created_at: datetime


class SourceInfo(BaseModel):
    id: str
    source_id: str
    source_version: str | None = None
    versions: list[SourceVersion] = Field(default_factory=list)
    created_at: datetime | None = None
    retired_at: datetime | None = None
    entities: int = 0
    relations: int = 0
    preferences: int = 0
    decisions: int = 0


class QuoteDrift(BaseModel):
    relation_id: str
    status: Literal["moved", "ambiguous", "changed", "gone"]
    evidence: Evidence
    start_offset: int | None = None
    end_offset: int | None = None


class QuoteCheck(BaseModel):
    source_id: str
    intact: int = 0
    drifted: list[QuoteDrift] = Field(default_factory=list)


class Tombstone(BaseModel):
    id: str
    kind: Literal["entity", "relation"]
    type: str
    cause: Literal["delete", "prune", "dedupe"]
    deleted_at: datetime
    from_entity: str | None = None
    to_entity: str | None = None


class EntityUpdate(BaseModel):
    id: str = Field(description="The entity id.")
    type: str = Field(description="The entity type.")
    name: str = Field(description="The display name.")
    at: datetime = Field(description="When the edit was written.")
    changes: dict[str, PropertyChange] = Field(description="Each property key the edit changed.")


TimelineChange = Literal[
    "entity_created",
    "entity_updated",
    "relation_added",
    "relation_revised",
    "relation_retired",
    "relation_certified",
    "relation_uncertified",
    "preference_added",
    "preference_revised",
    "preference_retired",
    "decision_created",
    "decision_updated",
    "entity_merged",
    "entity_unmerged",
    "source_version_added",
    "entity_deleted",
    "relation_deleted",
]
TIMELINE_CHANGES: tuple[str, ...] = get_args(TimelineChange)


class TimelineEvent(BaseModel):
    at: datetime
    change: TimelineChange
    record: (
        Entity
        | EntityUpdate
        | RevisedRelation
        | Relation
        | RevisedPreference
        | Preference
        | DecisionTrace
        | MergeRecord
        | SourceVersion
        | Tombstone
    )


class GraphDiff(BaseModel):
    since: datetime
    until: datetime
    relations_added: list[Relation] = Field(default_factory=list)
    relations_retired: list[Relation] = Field(default_factory=list)
    relations_revised: list[RevisedRelation] = Field(default_factory=list)
    entities_created: list[Entity] = Field(default_factory=list)
    entities_updated: list[EntityUpdate] = Field(default_factory=list)
    relations_certified: list[Relation] = Field(default_factory=list)
    relations_uncertified: list[Relation] = Field(default_factory=list)
    preferences_added: list[Preference] = Field(default_factory=list)
    preferences_revised: list[RevisedPreference] = Field(default_factory=list)
    preferences_retired: list[Preference] = Field(default_factory=list)
    decisions_created: list[DecisionTrace] = Field(default_factory=list)
    decisions_updated: list[DecisionTrace] = Field(default_factory=list)
    entities_merged: list[MergeRecord] = Field(default_factory=list)
    entities_unmerged: list[MergeRecord] = Field(default_factory=list)
    source_versions_added: list[SourceVersion] = Field(default_factory=list)
    entities_deleted: list[Tombstone] = Field(default_factory=list)
    relations_deleted: list[Tombstone] = Field(default_factory=list)
    limitations: list[str] = Field(
        default_factory=lambda: [
            "Entity edits other than property changes are not visible.",
            "Event time corrections are not visible.",
        ]
    )
    limitation_codes: list[str] = Field(
        default_factory=lambda: ["entity_edits_not_visible", "event_time_corrections_not_visible"]
    )
    next_cursor: str | None = None

    def timeline(self) -> list[TimelineEvent]:
        """The same changes as one list of events, oldest first, each at the known time that put it in the window.

        @return (list[TimelineEvent]): one event per list entry, ordered by time, change kind, id, and revision.
        """
        from ._diff import timeline

        return timeline(self)


def no_outcomes() -> dict[str, dict[str, int]]:
    """Count no record of any kind as created, updated, or unchanged.

    @return (dict[str, dict[str, int]]): zero of each outcome for entities, relations, preferences, and decisions.
    """
    return {
        kind: {"created": 0, "updated": 0, "unchanged": 0}
        for kind in ("entities", "relations", "preferences", "decisions")
    }


class HeldFact(BaseModel):
    kind: Literal["relation", "preference", "decision"] = Field(description="The kind of fact that was held.")
    reason: Literal["quote_missing", "quote_too_short", "quote_not_found"] = Field(
        description="Why its quote failed the check."
    )
    quote: str | None = Field(default=None, description="The quote the model gave, if any.")
    fact: dict[str, JsonValue] = Field(description="The fact as extracted, with entities by name.")
    source_id: str | None = Field(default=None, description="The source the fact was extracted from.")
    chunk_id: str | None = Field(default=None, description="The chunk the fact was extracted from.")


class InsertResult(_ShortRepr):
    source_id: str | None = Field(default=None, description="The source the facts were read from, if any.")
    source_version: str | None = Field(default=None, description="The version of the source text this insert stored.")
    created_at: datetime = Field(description="When the insert ran.")
    entities: list[Entity] = Field(default_factory=list, description="The entities written.")
    relations: list[Relation] = Field(default_factory=list, description="The relation versions written.")
    preferences: list[Preference] = Field(default_factory=list, description="The preference versions written.")
    decisions: list[DecisionTrace] = Field(default_factory=list, description="The decision traces written.")
    warnings: list[InsertWarning] = Field(
        default_factory=list, description="What went wrong or was changed, with a code each."
    )
    held: list[HeldFact] = Field(
        default_factory=list, description="The extracted facts not written because their quote failed the check."
    )
    merges: list[MergeRecord] = Field(default_factory=list, description="The entity merges entity resolution made.")
    tiers: dict[str, str] = Field(
        default_factory=dict, description="The engine that ran, by capability, such as extraction."
    )
    source_diff: SourceDiff | None = Field(
        default=None, description="With replace_source, the relations kept, added, and retired."
    )
    status: Outcome = Field(
        default="unchanged", description="Whether the insert created, updated, or left unchanged the source."
    )
    outcomes: dict[str, dict[str, int]] = Field(
        default_factory=no_outcomes,
        description="Per record kind, how many records were created, updated, or unchanged.",
    )
    usage: dict[str, int] | None = Field(
        default=None,
        description="The input_tokens and output_tokens of the LLM calls, when the provider reported them.",
    )


SyncStatus = Literal["unchanged", "added", "updated", "moved", "removed", "failed"]


class SyncedSource(BaseModel):
    source_id: str
    status: SyncStatus
    source_version: str | None = None
    source_diff: SourceDiff | None = None
    result: InsertResult | None = None
    moved_from: str | None = None


class SourceRetireResult(BaseModel):
    source_id: str
    source_diff: SourceDiff = Field(default_factory=SourceDiff)
    warnings: list[InsertWarning] = Field(default_factory=list)


class SyncResult(BaseModel):
    sources: list[SyncedSource] = Field(default_factory=list)
    warnings: list[InsertWarning] = Field(default_factory=list)


class WaitingSource(BaseModel):
    source_id: str = Field(description="The id of the source.")
    source_version: str = Field(description="The version whose facts are not built.")
    state: Literal["waiting", "failed"] = Field(
        description="waiting for its first extraction, or failed when a part of the last one failed."
    )
    since: datetime = Field(description="When `insert.text` saved the text.")
    error: str | None = Field(default=None, description="Why the last extraction failed, when it is known.")


class CodeLimits(BaseModel):
    files: int = 5000
    file_bytes: int = 1_048_576
    total_bytes: int = 52_428_800
    entries: int = 200_000
    entities: int = 200_000
    relations: int = 500_000


class CodeSkip(BaseModel):
    path: str
    reason: str
    message: str


class CodeNotice(BaseModel):
    path: str
    line: int | None = None
    code: str
    message: str


class CodeFile(BaseModel):
    path: str
    status: SyncStatus
    language: str | None = None
    source_version: str | None = None
    entities: int = 0
    relations: int = 0
    source_diff: SourceDiff | None = None


class CodeTotals(BaseModel):
    files: dict[str, int] = Field(default_factory=dict)
    skipped: int = 0
    skipped_by_reason: dict[str, int] = Field(default_factory=dict)
    calls: dict[str, int] = Field(default_factory=dict)
    entities: int = 0
    relations: int = 0
    retired: int = 0


class CodeIndexResult(BaseModel):
    roots: list[str] = Field(default_factory=list)
    files: list[CodeFile] = Field(default_factory=list)
    skipped: list[CodeSkip] = Field(default_factory=list)
    notices: list[CodeNotice] = Field(default_factory=list)
    ignored: int = 0
    warnings: list[InsertWarning] = Field(default_factory=list)
    totals: CodeTotals = Field(default_factory=CodeTotals)


class UnmergeResult(BaseModel):
    merge: MergeRecord
    entity: Entity
    survivor: Entity | None = None
    relations: list[Relation] = Field(default_factory=list)
    preferences: list[Preference] = Field(default_factory=list)
    decisions: list[DecisionTrace] = Field(default_factory=list)


class Page(BaseModel, Generic[T]):
    items: list[T] = Field(default_factory=list, description="The records on this page.")
    next_cursor: str | None = Field(default=None, description="The cursor of the next page; null on the last page.")

    def __iter__(self) -> Iterator[T]:  # type: ignore[override]
        return iter(self.items)

    def __len__(self) -> int:
        return len(self.items)


class DeleteResult(BaseModel):
    warnings: list[InsertWarning] = Field(default_factory=list)
    deleted_entities: int = 0
    deleted_relation_versions: int = 0
    deleted_decisions: int = 0
    deleted_preference_versions: int = 0
    restored_relations: int = 0


class SourceEraseResult(DeleteResult):
    source_id: str
    dry_run: bool = False
    erased: list[str] = Field(default_factory=list)
    source_versions: int = 0
    passages: int = 0
    evidence: int = 0


class EntityLabel(BaseModel):
    type: str = Field(description="The entity type.")
    name: str = Field(description="The display name.")


class RelationLabel(BaseModel):
    from_entity: str = Field(description="The id of the entity the relation starts at.")
    type: str = Field(description="The relation type.")
    to_entity: str = Field(description="The id of the entity the relation ends at.")


PruneCriterion = Literal["min_relevance", "older_than", "orphaned", "retired_before", "endpoint"]


class PrunedEntity(EntityLabel):
    matched: list[PruneCriterion] = Field(description="The criteria the entity matched.")


class PrunedRelation(RelationLabel):
    matched: list[PruneCriterion] = Field(
        description="The criteria the relation matched; endpoint when it goes with a removed entity."
    )


class DecayResult(BaseModel):
    dry_run: bool
    half_life_days: float
    now: datetime
    entities: dict[str, float] = Field(default_factory=dict)
    relations: dict[str, float] = Field(default_factory=dict)
    entity_details: dict[str, EntityLabel] = Field(default_factory=dict)
    relation_details: dict[str, RelationLabel] = Field(default_factory=dict)
    updated_entities: int = 0
    updated_relations: int = 0


class _PlanResult(BaseModel):
    @model_serializer(mode="wrap")
    def _omit_plan_deletes(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        """Serialize the result, leaving out the deleted block a dry run never fills.

        @param handler (SerializerFunctionWrapHandler): pydantic's default serializer.
        @return (dict[str, Any]): the serialized result.
        """
        data = handler(self)
        if getattr(self, "deleted", None) is None:
            data.pop("deleted", None)
        return data


class PruneResult(_PlanResult):
    dry_run: bool
    entity_ids: list[str] = Field(default_factory=list)
    relation_ids: list[str] = Field(default_factory=list)
    certified: list[str] = Field(default_factory=list)
    decision_steps: list[str] = Field(default_factory=list)
    merge_ids: list[str] = Field(default_factory=list)
    retired_versions: dict[str, int] = Field(default_factory=dict)
    entity_details: dict[str, PrunedEntity] = Field(default_factory=dict)
    relation_details: dict[str, PrunedRelation] = Field(default_factory=dict)
    deleted: DeleteResult | None = None
    note: str | None = None


class DedupeGroup(BaseModel):
    from_entity: str
    type: str
    to_entity: str
    survivor: str
    duplicates: list[str] = Field(default_factory=list)
    conflicts: dict[str, list[str]] = Field(default_factory=dict)
    versions_lost: dict[str, int] = Field(default_factory=dict)


class DedupeResult(_PlanResult):
    dry_run: bool
    groups: list[DedupeGroup] = Field(default_factory=list)
    certified: list[DedupeGroup] = Field(default_factory=list)
    deleted: DeleteResult | None = None
    note: str | None = None


class MigrateAttributesResult(BaseModel):
    dry_run: bool
    entities: int = 0
    conflicts: list[str] = Field(default_factory=list)
    warnings: list[InsertWarning] = Field(default_factory=list)


class RenameTypeResult(BaseModel):
    dry_run: bool
    old: str
    new: str
    entities: int = 0
    relations: int = 0
    preferences: int = 0
    decisions: int = 0
    conflicts: list[str] = Field(default_factory=list)
    warnings: list[InsertWarning] = Field(default_factory=list)


class RetypeResult(BaseModel):
    entity: Entity
    old_id: str
    old_type: str
    relations: int = 0
    preferences: int = 0
    decisions: int = 0
    new_ids: dict[str, str] = Field(default_factory=dict)
    warnings: list[InsertWarning] = Field(default_factory=list)


class DuplicateEntityGroup(BaseModel):
    entities: list[str]
    reason: Literal["external_id", "alias", "similarity"]
    confidence: float


class CypherResult(BaseModel):
    columns: list[str] = Field(default_factory=list)
    rows: list[dict[str, Any]] = Field(default_factory=list)
    counters: dict[str, int] = Field(default_factory=dict)
    warnings: list[str] = Field(default_factory=list)

    @field_validator("rows", mode="before")
    @classmethod
    def _result_depth(cls, rows: Iterable[dict[str, Any]]) -> Iterable[dict[str, Any]]:
        """Bound result cell nesting.

        @param rows (Iterable[dict[str, Any]]): the rows.
        @return (Iterable[dict[str, Any]]): the checked rows.
        """
        containers = (dict, list, tuple)
        pending = [(value, 0) for row in rows for value in row.values() if isinstance(value, containers)]
        while pending:
            value, depth = pending.pop()
            if depth >= 254:
                raise ValidationError("run_cypher result exceeds the maximum nesting depth of 254", field="rows")
            items = value.values() if isinstance(value, dict) else value
            pending.extend((item, depth + 1) for item in items if isinstance(item, containers))
        return rows


class PlanNode(InputModel):
    var: str
    type: str | None = None


class PlanRelation(InputModel):
    var: str
    from_node: str
    to_node: str
    type: str | None = None


class PlanFilter(InputModel):
    field: str
    op: Literal["eq", "ne", "lt", "lte", "gt", "gte", "in", "starts_with"] = "eq"
    value: Annotated[str | list[str], SkipValidation]


class PlanOrder(InputModel):
    field: str
    descending: StrictBool = False


class QueryPlan(TopInputModel):
    input_label: ClassVar[str] = "query plan"

    nodes: list[PlanNode]
    relations: list[PlanRelation] = Field(default_factory=list)
    where: list[PlanFilter] = Field(default_factory=list)
    select: list[str]
    order_by: list[PlanOrder] = Field(default_factory=list)
    limit: Annotated[int, SkipValidation] = 50


class QueryResult(BaseModel):
    columns: list[str]
    rows: list[dict[str, Any]]
    query: str
    params: dict[str, Any]


class EntityInput(InputModel):
    input_label: ClassVar[str] = "entity"

    id: str | None = None
    type: str
    name: str
    aliases: list[str] = Field(default_factory=list)
    external_ids: dict[str, str] = Field(default_factory=dict)
    properties: dict[str, JsonValue] = Field(default_factory=dict)

    @model_validator(mode="before")
    @classmethod
    def _derive_type(cls, data: object) -> object:
        """Fill type from id. @param data (object): raw input. @return (object): input with type."""
        if isinstance(data, Mapping) and "type" not in data and isinstance(data.get("id"), str):
            cls._reject_unknown_keys(data)
            return {**data, "type": canonical_entity_id(data["id"]).split(":", 1)[0]}
        return data

    @field_validator("type", "name")
    @classmethod
    def _require_non_empty(cls, value: str) -> str:
        if not value or _is_blank(value):
            raise ValidationError(
                "entity type and name cannot be empty; an entity needs both, e.g. type='Person', name='Jane Doe'"
            )
        return value.strip()

    @field_validator("aliases")
    @classmethod
    def _clean_aliases(cls, value: list[str]) -> list[str]:
        for alias in value:
            if not isinstance(alias, str):
                raise ValidationError(f"entity alias must be a string, got {type_name(alias)}")
            _require_no_control("entity alias", alias)
        return value

    _proto_keys = field_validator("external_ids", "properties", mode="before")(_reject_proto_keys)
    _clean_json = _check(_require_clean_json, "entity property and external id", "external_ids", "properties")
    _json_depth = _check(_require_json_depth, "entity property and external id", "properties", mode="before")


def _facts_time(value: object) -> object:
    """Read a facts time as parse_time reads ISO 8601 text, with no relative form and the TypeScript port's errors.

    @param value (object): a datetime, a date, ISO 8601 text, or None.
    @return (object): the datetime, or None; raises ValueError for any other type or for text that is not ISO 8601.
    """
    if value is None or isinstance(value, datetime):
        return value
    if not isinstance(value, str | date):
        raise ValueError(f"expected an ISO 8601 string or a datetime, got {type_name(value)}")
    from ._ops import parse_time

    try:
        return parse_time(value, "event_time", relative=False)
    except ValidationError as exc:
        raise ValueError(f"Invalid ISO 8601 string: {json.dumps(value, ensure_ascii=False)}") from exc


FactsTime = Annotated[datetime | None, BeforeValidator(_facts_time)]


def _evidence_offset(value: object) -> object:
    """Reject nonnumeric evidence offsets before integer validation.

    @param value (object): the raw offset.
    @return (object): the numeric offset or None.
    """
    if value is not None and (isinstance(value, bool) or not isinstance(value, int | float)):
        raise ValueError("expected number")
    return value


class EvidenceInput(InputModel):
    input_label: ClassVar[str] = "evidence"

    source_id: str
    chunk_id: str | None = None
    quote: str | None = None
    start_offset: Annotated[int | None, BeforeValidator(_evidence_offset)] = None
    end_offset: Annotated[int | None, BeforeValidator(_evidence_offset)] = None
    confidence: StrictFloat | None = None
    alignment: QuoteAlignment | None = None

    _clean_source_id = _check(_require_no_control, "evidence source_id", "source_id")

    @field_validator("chunk_id")
    @classmethod
    def _clean_chunk_id(cls, value: str | None) -> str | None:
        if value is not None:
            _require_no_control("evidence chunk_id", value)
        return value

    @field_validator("quote")
    @classmethod
    def _clean_quote(cls, value: str | None) -> str | None:
        if value is not None and _unstorable(value):
            raise ValidationError("evidence quote cannot contain NUL or unpaired surrogate characters")
        return value

    @field_validator("confidence")
    @classmethod
    def _finite_confidence(cls, value: float | None) -> float | None:
        if value is not None:
            _require_unit("evidence confidence", value, finite=True)
        return value


class CertificationInput(InputModel):
    input_label: ClassVar[str] = "certification"

    by: str
    at: FactsTime = None
    until: FactsTime = None
    note: str | None = None

    @field_validator("note")
    @classmethod
    def _require_note(cls, value: str | None) -> str | None:
        if value is not None and not value.strip():
            raise ValidationError("certification note must be a non-empty string")
        if value is not None and _has_control(value, lines=True):
            raise ValidationError("certification note cannot contain control or surrogate characters")
        return value

    @field_validator("by")
    @classmethod
    def _require_by(cls, value: str) -> str:
        if not value.strip():
            raise ValidationError("certification by must be a non-empty string")
        _require_no_control("certification by", value)
        return value

    @model_validator(mode="after")
    def _require_at(self) -> "CertificationInput":
        if self.at is None:
            raise ValidationError("certification at must be a datetime or ISO 8601 text")
        from ._serde import aware

        if aware(self.at) > datetime.now(timezone.utc):
            raise ValidationError("certification at must not be in the future")
        if self.until is not None and aware(self.until) > datetime.now(timezone.utc):
            raise ValidationError("certification until must not be in the future")
        if self.until is not None and aware(self.until) < aware(self.at):
            raise ValidationError("certification until must not be before at")
        return self


class EntityRefInput(InputModel):
    input_label: ClassVar[str] = "entity reference"

    type: str
    name: str


def _entity_ref(value: object) -> object:
    """Turn a {type, name} entity reference into its entity id, leaving any other value for the field to check.

    @param value (object): an entity id, a {type, name} mapping, or anything else.
    @return (object): the entity id the mapping names, else value unchanged.
    """
    if not isinstance(value, Mapping):
        return value
    ref = cast(EntityRefInput, as_input(EntityRefInput, value, "entity reference"))
    return entity_id(ref.type, ref.name)


EntityRef = Annotated[str, BeforeValidator(_entity_ref)]


class RelationInput(InputModel):
    input_label: ClassVar[str] = "relation"

    id: str | None = None
    from_entity: EntityRef
    type: str
    to_entity: EntityRef
    properties: dict[str, JsonValue] = Field(default_factory=dict)
    event_time: FactsTime = None
    evidence: list[EvidenceInput] = Field(default_factory=list)
    certifications: list[CertificationInput] = Field(default_factory=list)

    @field_validator("type")
    @classmethod
    def _normalize_type(cls, value: str) -> str:
        return normalize_rel_type(value)

    @model_serializer(mode="wrap")
    def _omit_no_certifications(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        """Serialize the relation, leaving out certifications when it lists none, as the TypeScript port does.

        @param handler (SerializerFunctionWrapHandler): pydantic's default serializer.
        @return (dict[str, Any]): the serialized relation.
        """
        data = handler(self)
        if not self.certifications:
            data.pop("certifications", None)
        return data

    _proto_keys = field_validator("properties", mode="before")(_reject_proto_keys)
    _clean_json = _check(_require_clean_json, "relation property", "properties")
    _json_depth = _check(_require_json_depth, "relation property", "properties", mode="before")


class PreferenceInput(InputModel):
    input_label: ClassVar[str] = "preference"

    id: str | None = None
    subject_entity: EntityRef
    stance: Stance = "preference"
    key: str
    value_entity: EntityRef
    about_entity: EntityRef | None = None
    strength: StrictFloat | None = None
    properties: dict[str, JsonValue] = Field(default_factory=dict)
    event_time: FactsTime = None

    _clean_key = _check(_require_no_control, "preference key", "key")
    _proto_keys = field_validator("properties", mode="before")(_reject_proto_keys)
    _clean_json = _check(_require_clean_json, "preference property", "properties")
    _json_depth = _check(_require_json_depth, "preference property", "properties", mode="before")


class DecisionTraceInput(InputModel):
    input_label: ClassVar[str] = "decision"

    id: str | None = None
    title: str
    steps: list[str] = Field(default_factory=list)
    actor_entity: EntityRef | None = None
    summary: str | None = None
    rationale: str | None = None
    outcome_entity: EntityRef | None = None
    alternative_entities: list[EntityRef] = Field(default_factory=list)
    status: Status | None = None
    event_time: FactsTime = None


class Extraction(TopInputModel):
    input_label: ClassVar[str] = "facts"

    entities: list[EntityInput] = Field(default_factory=list)
    relations: list[RelationInput] = Field(default_factory=list)
    preferences: list[PreferenceInput] = Field(default_factory=list)
    decisions: list[DecisionTraceInput] = Field(default_factory=list)
    extraction_fingerprint: str | None = None
    exported_at: FactsTime = None


class ExportFacts(Extraction):
    def model_dump(self, **kwargs: object) -> dict[str, Any]:
        """Dump only the fields the export set, the facts JSON insert.facts reads.

        @param kwargs (object): model_dump options.
        @return (dict[str, Any]): the facts.
        """
        return super().model_dump(**{"exclude_unset": True, **kwargs})

    def model_dump_json(self, **kwargs: object) -> str:
        """Dump only the fields the export set, as JSON text.

        @param kwargs (object): model_dump_json options.
        @return (str): the facts JSON.
        """
        return super().model_dump_json(**{"exclude_unset": True, **kwargs})


class SnapshotHeader(BaseModel):
    kind: Literal["snapshot"] = "snapshot"
    version: int
    namespace: str


class SnapshotNode(BaseModel):
    kind: Literal["node"] = "node"
    label: str
    props: dict[str, Any]


class SnapshotEdge(BaseModel):
    kind: Literal["edge"] = "edge"
    type: str
    from_label: str
    from_id: str
    to_label: str
    to_id: str
    props: dict[str, Any]


class SnapshotEnd(BaseModel):
    kind: Literal["end"] = "end"
    nodes: int
    edges: int


SnapshotRow = Annotated[SnapshotHeader | SnapshotNode | SnapshotEdge | SnapshotEnd, Field(discriminator="kind")]


class SnapshotImport(BaseModel):
    nodes: int = 0
    edges: int = 0


LLM_TIMEOUT = 120.0
LLM_CONCURRENCY = 4
LLM_MAX_TOKENS = 8192
LLM_MAX_RETRIES = 3
_DIRECT_PROVIDERS = frozenset(
    ("anthropic", "openai", "gemini", "google", "mistral", "xai", "deepseek", "cohere", "perplexity")
)
_KNOWN_PROVIDERS = _DIRECT_PROVIDERS | {
    "azure",
    "bedrock",
    "cerebras",
    "fireworks",
    "fireworks_ai",
    "gateway",
    "groq",
    "ollama",
    "openrouter",
    "together_ai",
    "togetherai",
    "vertex",
    "vertex_ai",
}
_SAME_PROVIDER = {"google": "gemini"}


def conflicting_prefix(provider: str, model: str, base_url: str | None) -> str | None:
    """Find a known provider prefix on a first-party provider's model that names another provider, such as gemini/x.

    Routers (openrouter, groq, together, and the like) and any provider with a base_url take vendor-prefixed
    models, so only a first-party provider without a base_url is checked, and only against a known prefix.

    @param provider (str): the configured provider.
    @param model (str): the configured model.
    @param base_url (str | None): the configured base URL.
    @return (str | None): the conflicting prefix as written in the model, or None when there is no conflict.
    """
    prefix, sep, _ = model.partition("/")
    own, other = provider.lower(), prefix.lower()
    known = sep and not base_url and own in _DIRECT_PROVIDERS and other in _KNOWN_PROVIDERS
    return prefix if known and _SAME_PROVIDER.get(own, own) != _SAME_PROVIDER.get(other, other) else None


_SECRET_MASK = "**********"


class LLMConfig(TopInputModel):
    input_label: ClassVar[str] = "llm config"

    provider: str
    model: str
    api_key: SecretStr | None = None
    base_url: str | None = None
    temperature: float = 0.0
    max_retries: int = Field(default=LLM_MAX_RETRIES, ge=0)
    timeout: float | None = Field(default=LLM_TIMEOUT, gt=0)
    concurrency: int = Field(default=LLM_CONCURRENCY, ge=1)
    max_tokens: int | None = Field(default=None, ge=1, le=MAX_SAFE_INTEGER, strict=True)
    requests_per_minute: int | None = Field(default=None, ge=1, le=MAX_SAFE_INTEGER, strict=True)
    extra_headers: dict[str, SecretStr] | None = None
    extra_body: dict[str, JsonValue] | None = None

    @field_validator("api_key")
    @classmethod
    def _reject_masked_key(cls, value: SecretStr | None) -> SecretStr | None:
        """Reject the mask a dumped config holds in place of the key.

        @param value (SecretStr | None): the key.
        @return (SecretStr | None): the key; raises ValueError when it is the mask.
        """
        if value is not None and value.get_secret_value() == _SECRET_MASK:
            raise ValueError("the masked placeholder is not a key; pass the real key")
        return value

    @field_validator("extra_headers")
    @classmethod
    def _reject_masked_headers(cls, value: dict[str, SecretStr] | None) -> dict[str, SecretStr] | None:
        """Reject the mask a dumped config holds in place of a header value.

        @param value (dict[str, SecretStr] | None): the headers.
        @return (dict[str, SecretStr] | None): the headers; raises ValueError when a value is the mask.
        """
        if any(v.get_secret_value() == _SECRET_MASK for v in (value or {}).values()):
            raise ValueError("the masked placeholder is not a header value; pass the real value")
        return value

    @model_validator(mode="after")
    def _validate_config(self) -> "LLMConfig":
        """Validate provider routing and the model prefix when constructing the config.

        @return (LLMConfig): the config; raises ValidationError on a conflict.
        """
        from .llm.base import check_llm_config

        check_llm_config(self)
        prefix = conflicting_prefix(self.provider, self.model, self.base_url)
        if prefix is not None:
            raise ValidationError(
                f"provider {self.provider!r} conflicts with model prefix {prefix!r}",
                code="invalid_setting",
                field="provider",
            )
        return self


class PromptTemplate(InputModel):
    input_label: ClassVar[str] = "prompt"

    system: str
    user: str
    version: str


class ExtractionInstructions(InputModel):
    input_label: ClassVar[str] = "instructions"

    entities: str | None = None
    relations: str | None = None
    preferences: str | None = None
    decisions: str | None = None


class ExtractionPrompts(InputModel):
    input_label: ClassVar[str] = "prompts"

    entities: PromptTemplate | None = None
    relations: PromptTemplate | None = None
    preferences: PromptTemplate | None = None
    decisions: PromptTemplate | None = None


class ParsedDocument(BaseModel):
    text: str
    media_type: str
    metadata: dict[str, JsonValue] = Field(default_factory=dict)


class ScoreParts(BaseModel):
    words: float | None = None
    substring: float | None = None
    phrase: float | None = None
    link: float | None = None
    embedding: float | None = None
    rerank: float | None = None


class RetrievalSeed(BaseModel):
    id: str
    score: float
    matched: list[str] = Field(default_factory=list)
    entity: Entity | None = None
    parts: ScoreParts | None = None

    @model_serializer(mode="wrap")
    def _omit_parts(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        """Serialize the model, leaving out parts when the score was not explained.

        @param handler (SerializerFunctionWrapHandler): pydantic's default serializer.
        @return (dict[str, Any]): the serialized model.
        """
        data = handler(self)
        if self.parts is None:
            data.pop("parts", None)
        return data


class Subgraph(BaseModel):
    entities: list[Entity] = Field(default_factory=list)
    relations: list[Relation] = Field(default_factory=list)
    preferences: list[Preference] = Field(default_factory=list)
    decisions: list[DecisionTrace] = Field(default_factory=list)


ContextKind = Literal["passage", "relation", "preference", "decision", "entity"]
ContextLabel = Literal["certified", "conflict", "unsourced", "via_hub", "reversed", "superseded"]


class ContextEvidence(BaseModel):
    n: int
    kind: ContextKind
    id: str
    text: str
    labels: list[ContextLabel] = Field(default_factory=list)
    source_id: str | None = None
    source_version: str | None = None
    source_ids: list[str] = Field(default_factory=list)
    metadata: dict[str, JsonValue] | None = None
    start_offset: int | None = Field(
        default=None,
        description="Where a passage starts, in characters into the source text as stored, after any masking.",
    )
    end_offset: int | None = Field(
        default=None,
        description="Where a passage ends, in characters into the source text as stored, after any masking.",
    )


class ContextRecord(BaseModel):
    kind: ContextKind
    id: str
    text: str
    labels: list[ContextLabel] = Field(default_factory=list)
    n: int | None = None
    source_id: str | None = None
    source_version: str | None = None
    source_ids: list[str] = Field(default_factory=list)
    metadata: dict[str, JsonValue] | None = None
    start_offset: int | None = Field(
        default=None,
        description="Where a passage starts, in characters into the source text as stored, after any masking.",
    )
    end_offset: int | None = Field(
        default=None,
        description="Where a passage ends, in characters into the source text as stored, after any masking.",
    )
    score: float | None = None


class ContextData(BaseModel):
    subgraph: Subgraph
    records: list[ContextRecord]


class RelationConflict(BaseModel):
    endpoint: str
    side: Literal["from", "to"]
    type: str
    relations: list[str]


class RetrievalResult(_ShortRepr):
    reason: str | None = None
    query: str
    strategy: str
    seeds: list[RetrievalSeed] = Field(default_factory=list)
    subgraph: Subgraph = Field(default_factory=Subgraph)
    context: str = ""
    tiers: dict[str, str] = Field(default_factory=dict)
    hubs: list[str] = Field(default_factory=list)
    evidence: list[ContextEvidence] | None = None
    context_records: list[ContextRecord] = Field(default_factory=list)
    conflicts: list[RelationConflict] = Field(default_factory=list)
    truncated: bool = False
    similar: list[str] = Field(default_factory=list)
    context_tokens: int = 0
    omitted_records: int = 0
    max_nodes_reached: bool = False

    @model_serializer(mode="wrap")
    def _omit_unnumbered(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        """Serialize the result, leaving out evidence when the context was not numbered, truncated and
        max_nodes_reached when false, and similar when empty.

        @param handler (SerializerFunctionWrapHandler): pydantic's default serializer.
        @return (dict[str, Any]): the serialized result.
        """
        data = handler(self)
        if self.evidence is None:
            data.pop("evidence", None)
        if not self.truncated:
            data.pop("truncated", None)
        if not self.max_nodes_reached:
            data.pop("max_nodes_reached", None)
        if not self.similar:
            data.pop("similar", None)
        return data


class UnsupportedSentence(BaseModel):
    sentence: str
    cited: list[int]
    missing: list[str]
    closest: int | None = None


class CitationReport(BaseModel):
    ok: bool
    unknown: list[int] = Field(default_factory=list)
    uncited: list[str] = Field(default_factory=list)
    unsupported: list[UnsupportedSentence] = Field(default_factory=list)


class SearchPassage(BaseModel):
    source_id: str
    source_version: str
    section: str = ""
    text: str


class SearchLink(BaseModel):
    id: str
    name: str


class SearchHit(BaseModel):
    kind: Literal["entity", "passage"]
    id: str
    score: float
    matched: list[str] = Field(default_factory=list)
    entity: Entity | None = None
    passage: SearchPassage | None = None
    parts: ScoreParts | None = None
    via: SearchLink | None = None

    @model_serializer(mode="wrap")
    def _omit_parts(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        """Serialize the model, leaving out parts when the score was not explained and via when no link raised it.

        @param handler (SerializerFunctionWrapHandler): pydantic's default serializer.
        @return (dict[str, Any]): the serialized model.
        """
        data = handler(self)
        for key in ("parts", "via"):
            if getattr(self, key) is None:
                data.pop(key, None)
        return data


class SearchResult(_ShortRepr):
    reason: str | None = None
    query: str
    hits: list[SearchHit] = Field(default_factory=list)
    tiers: dict[str, str] = Field(default_factory=dict)


class EntityMatch(BaseModel):
    entity: Entity = Field(description="The matched entity.")
    score: float = Field(description="How well it matched, from 0 to 1.")
    matched: Literal["name", "alias", "similarity", "external_id"] = Field(description="What the lookup matched.")


class Neighbor(BaseModel):
    entity: Entity
    distance: int


class NeighborsResult(BaseModel):
    start: Entity
    neighbors: list[Neighbor] = Field(default_factory=list)
    relations: list[Relation] = Field(default_factory=list)
    truncated: bool = False


class ImpactedEntity(BaseModel):
    entity: Entity
    distance: int
    via: Relation


class ImpactResult(BaseModel):
    start: Entity
    reached: list[ImpactedEntity] = Field(default_factory=list)
    notices: list[CodeNotice] = Field(default_factory=list)
    truncated: bool = False


class ChangeImpactResult(BaseModel):
    changed: list[Entity] = Field(default_factory=list)
    reached: list[ImpactedEntity] = Field(default_factory=list)
    deleted: list[str] = Field(default_factory=list)
    notices: list[CodeNotice] = Field(default_factory=list)
    truncated: bool = False


class UnusedFunction(BaseModel):
    entity: Entity
    unresolved_calls: int = 0


class UnusedResult(BaseModel):
    unused: list[UnusedFunction] = Field(default_factory=list)
    truncated: bool = False


class ReachedEndpoint(BaseModel):
    endpoint: Entity
    handler: Entity
    distance: int


class EndpointsResult(BaseModel):
    start: Entity
    endpoints: list[ReachedEndpoint] = Field(default_factory=list)
    truncated: bool = False


class PathStep(BaseModel):
    relation: Relation
    direction: Literal["out", "in"]
    entity: Entity


class PathResult(BaseModel):
    start: Entity
    end: Entity
    found: bool
    steps: list[PathStep] = Field(default_factory=list)
    truncated: bool = False

    @model_serializer(mode="wrap")
    def _omit_complete(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        """Serialize the path, leaving out truncated unless a store cut a read short.

        @param handler (SerializerFunctionWrapHandler): pydantic's default serializer.
        @return (dict[str, Any]): the serialized path.
        """
        data = handler(self)
        if not self.truncated:
            data.pop("truncated", None)
        return data


class TermCoverage(BaseModel):
    term: str
    status: Literal[
        "entity", "type", "definition", "relation", "property", "passage", "value", "schema_only", "missing"
    ]
    matches: list[str] = Field(default_factory=list)
    certified: bool = False
    matched: Literal["name", "alias"] | None = None


class MatchedValue(BaseModel):
    term: str
    entity_id: str
    property: str
    value: str


class MissingInformation(BaseModel):
    reason: Literal[
        "no_terms",
        "not_stored",
        "stored_later",
        "schema_only",
        "not_connected",
        "hub_only",
        "no_shared_passage",
        "empty_graph",
    ]
    terms: list[str] = Field(default_factory=list)
    suggestion: str | None = None


class AmbiguousEntity(BaseModel):
    id: str
    name: str
    type: str


class TermAmbiguity(BaseModel):
    term: str
    count: int
    entities: list[AmbiguousEntity] = Field(default_factory=list)


class AnswerabilityReport(BaseModel):
    question: str
    verdict: Literal["answerable", "partial", "not_answerable", "uncertain"]
    terms: list[TermCoverage] = Field(default_factory=list)
    missing: list[str] = Field(default_factory=list)
    connected: bool
    hops: int | None = None
    hub_only: list[list[str]] = Field(default_factory=list)
    matched_values: list[MatchedValue] = Field(default_factory=list)
    missing_information: list[MissingInformation] = Field(default_factory=list)
    ambiguities: list[TermAmbiguity] = Field(default_factory=list)
    note: str | None = None
    truncated: bool = False

    @model_serializer(mode="wrap")
    def _omit_whole(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        """Serialize the report, leaving out truncated unless it judged only the rows a question names.

        @param handler (SerializerFunctionWrapHandler): pydantic's default serializer.
        @return (dict[str, Any]): the serialized report.
        """
        data = handler(self)
        if not self.truncated:
            data.pop("truncated", None)
        return data


class LintIssue(BaseModel):
    code: Literal[
        "orphan_entity",
        "unsupported_fact",
        "stale_decision_step",
        "type_off_schema",
        "missing_required_property",
        "property_type_mismatch",
        "property_rule_violation",
        "undeclared_property",
        "endpoint_type_violation",
        "cardinality_violation",
        "unresolved_placeholder",
        "missing_trgm_index",
        "similar_namespace",
    ]
    severity: Literal["error", "warning", "info"]
    count: int
    sample: list[str] = Field(default_factory=list)


class Readiness(BaseModel):
    ready: bool
    store: str
    namespace: str
    reachable: bool
    error: str | None = None
    error_code: str | None = None
    has_schema: bool
    tiers: dict[str, str]
    counts: dict[str, int | dict[str, int]] | None = None
    lint: list[LintIssue] = Field(default_factory=list)


class NamespaceInfo(BaseModel):
    namespace: str
    entities: int
    relations: int
    relation_history: int
    preferences: int
    preference_history: int
    decisions: int
    sources: int
    passages: int


class DropNamespaceResult(BaseModel):
    namespace: str
    dry_run: bool
    nodes: int
    entities: int
    relations: int
    relation_history: int
    preferences: int
    preference_history: int
    decisions: int
    sources: int
    source_versions: int
    passages: int
    tombstones: int
    has_schema: bool
