from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable, Iterator, Mapping
from dataclasses import replace
from datetime import datetime
from itertools import combinations
from typing import Any, Literal

from pydantic import AliasChoices, BaseModel, Field, PrivateAttr, field_validator
from pydantic import ValidationError as PydanticValidationError

from .. import ids as _ids
from .._ops import (
    _json_equal,
    _reject_reserved_rel_type,
    _require_json_mapping,
    _require_optional_text,
    _validate_entity_identity,
    _validate_strength,
    fold_warning,
    parse_time,
)
from .._serde import EDGE_TYPES, preference_stance_of
from .._tracing import llm_attributes, traced
from .._unicode import LETTER_CLASS, LazyPattern, lower
from ..errors import ExtractionError, SetupError, ValidationError
from ..llm.base import rate_limited, resolve_llm, summarize_error
from ..llm.tasks import LLMTasks, check_llm_tasks, extraction_models
from ..models import (
    LLM_CONCURRENCY,
    DecisionTraceInput,
    EntityInput,
    EvidenceInput,
    Extraction,
    ExtractionInstructions,
    ExtractionPrompts,
    HeldFact,
    InsertWarning,
    ParsedDocument,
    PreferenceInput,
    RelationInput,
    Stance,
    Status,
    issue_line,
)
from ..protocols import LLMClient
from ..schema import Schema, canonical_entity_type, canonicalize_types, render_schema_catalog
from .chunking import Chunk, Chunking, chunk_by
from .prompts import QUOTE_INSTRUCTION, check_prompts, effective_instruction, effective_prompt, render

__all__ = [
    "LLMExtractor",
    "EntityOut",
    "EntitiesOut",
    "RelationOut",
    "RelationsOut",
    "PreferenceOut",
    "PreferencesOut",
    "StepOut",
    "DecisionOut",
    "DecisionsOut",
    "QuotedRelationsOut",
    "QuotedPreferencesOut",
    "QuotedDecisionsOut",
]


class EntityOut(BaseModel):
    type: str
    name: str
    aliases: list[str] | None = None
    _evidence: EvidenceInput | None = PrivateAttr(default=None)


class EntitiesOut(BaseModel):
    entities: list[EntityOut]


class RelationOut(BaseModel):
    from_entity: str = Field(validation_alias=AliasChoices("from_entity", "from_name"))
    type: str
    to_entity: str = Field(validation_alias=AliasChoices("to_entity", "to_name"))
    properties: dict[str, Any] = Field(default_factory=dict)
    event_time: str | None = None
    _evidence: EvidenceInput | None = PrivateAttr(default=None)

    @property
    def from_name(self) -> str:
        """Read the legacy alias of from_entity.

        @return (str): the canonical endpoint value.
        """
        return self.from_entity

    @property
    def to_name(self) -> str:
        """Read the legacy alias of to_entity.

        @return (str): the canonical endpoint value.
        """
        return self.to_entity


def _lenient_event_time(value: str | None) -> datetime | None:
    """Parse an extracted event_time; a bare year 0001-9999 becomes Jan 1 UTC, and unparseable values become None.

    @param value (str | None): ISO text, a four-digit year, or None.
    @return (datetime | None): the time, or None when absent or not parseable.
    """
    text = (value or "").strip()
    if not text:
        return None
    try:
        return parse_time(text, "event_time", relative=False)
    except ValidationError:
        return None


class RelationsOut(BaseModel):
    relations: list[RelationOut]


class PreferenceOut(BaseModel):
    subject_entity: str = Field(validation_alias=AliasChoices("subject_entity", "subject_name"))
    stance: Stance = "preference"
    key: str
    value_entity: str = Field(validation_alias=AliasChoices("value_entity", "value_name"))
    about_entity: str | None = Field(default=None, validation_alias=AliasChoices("about_entity", "about_name"))
    strength: float | None = None
    _evidence: EvidenceInput | None = PrivateAttr(default=None)

    @field_validator("strength", mode="before")
    @classmethod
    def _numeric_strength(cls, value: object) -> object:
        """Read a strength sent as a boolean or a number in text as that number, as a lax parse would.

        @param value (object): the strength in the reply.
        @return (object): the number, or the value unchanged when it is not one.
        """
        if isinstance(value, bool):
            return float(value)
        if isinstance(value, str) and value.strip().isascii():
            try:
                return float(value)
            except ValueError:
                pass
        return value

    @property
    def subject_name(self) -> str:
        """Read the legacy alias of subject_entity.

        @return (str): the canonical endpoint value.
        """
        return self.subject_entity

    @property
    def value_name(self) -> str:
        """Read the legacy alias of value_entity.

        @return (str): the canonical endpoint value.
        """
        return self.value_entity

    @property
    def about_name(self) -> str | None:
        """Read the legacy alias of about_entity.

        @return (str | None): the canonical endpoint value.
        """
        return self.about_entity


class PreferencesOut(BaseModel):
    preferences: list[PreferenceOut]


class StepOut(BaseModel):
    from_entity: str = Field(validation_alias=AliasChoices("from_entity", "from_name"))
    type: str
    to_entity: str = Field(validation_alias=AliasChoices("to_entity", "to_name"))

    @property
    def from_name(self) -> str:
        """Read the legacy alias of from_entity.

        @return (str): the canonical endpoint value.
        """
        return self.from_entity

    @property
    def to_name(self) -> str:
        """Read the legacy alias of to_entity.

        @return (str): the canonical endpoint value.
        """
        return self.to_entity


class DecisionOut(BaseModel):
    title: str
    actor_entity: str | None = Field(default=None, validation_alias=AliasChoices("actor_entity", "actor_name"))
    summary: str | None = None
    rationale: str | None = None
    outcome_entity: str | None = Field(default=None, validation_alias=AliasChoices("outcome_entity", "outcome_name"))
    alternative_entities: list[str] = Field(
        default_factory=list, validation_alias=AliasChoices("alternative_entities", "alternative_names")
    )
    status: Status | None = None
    steps: list[StepOut] = Field(default_factory=list)
    _evidence: EvidenceInput | None = PrivateAttr(default=None)

    @property
    def actor_name(self) -> str | None:
        """Read the legacy alias of actor_entity.

        @return (str | None): the canonical endpoint value.
        """
        return self.actor_entity

    @property
    def outcome_name(self) -> str | None:
        """Read the legacy alias of outcome_entity.

        @return (str | None): the canonical endpoint value.
        """
        return self.outcome_entity

    @property
    def alternative_names(self) -> list[str]:
        """Read the legacy alias of alternative_entities.

        @return (list[str]): the canonical endpoint value.
        """
        return self.alternative_entities


class DecisionsOut(BaseModel):
    decisions: list[DecisionOut]


class QuotedRelationOut(RelationOut):
    quote: str | None = None


class QuotedRelationsOut(BaseModel):
    relations: list[QuotedRelationOut]


class QuotedPreferenceOut(PreferenceOut):
    quote: str | None = None


class QuotedPreferencesOut(BaseModel):
    preferences: list[QuotedPreferenceOut]


class QuotedDecisionOut(DecisionOut):
    quote: str | None = None


class QuotedDecisionsOut(BaseModel):
    decisions: list[QuotedDecisionOut]


_QUOTED: dict[str, tuple[type[BaseModel], Literal["relation", "preference", "decision"]]] = {
    "relations": (QuotedRelationsOut, "relation"),
    "preferences": (QuotedPreferencesOut, "preference"),
    "decisions": (QuotedDecisionsOut, "decision"),
}
_MIN_QUOTE = 3


_EntityOut = EntityOut
_EntitiesOut = EntitiesOut
_RelOut = RelationOut
_RelationsOut = RelationsOut
_PrefOut = PreferenceOut
_PreferencesOut = PreferencesOut
_StepOut = StepOut
_DecOut = DecisionOut
_DecisionsOut = DecisionsOut


_log = logging.getLogger(__name__)


def log_partial_failures(warnings: list[InsertWarning]) -> None:
    """Log each extraction_partial_failure warning, so the CLI need not print it again.

    @param warnings (list[InsertWarning]): the extraction's warnings.
    @return (None): nothing.
    """
    for warning in warnings:
        if warning.code == "extraction_partial_failure":
            _log.warning("%s: %s", warning.code, warning.message, extra={"code": warning.code})


_FALLBACK_TYPE = "Thing"
_LETTER = LazyPattern(f"[{LETTER_CLASS}]")


def _norm(name: str) -> str:
    return lower(name.strip())


def _endpoint_types(schema: Schema | None, rtype: str, side: str) -> list[str]:
    """List the entity types a schema allows on one side of a relation type.

    @param schema (Schema | None): the schema, or None for none.
    @param rtype (str): the relation type as extracted, matched with its schema aliases ignoring case.
    @param side (str): "from" or "to".
    @return (list[str]): the allowed types, empty when the schema does not name the relation type.
    """
    for rel in schema.relations if schema else []:
        if _norm(rtype) in {_norm(rel.type), *(_norm(a) for a in rel.aliases)}:
            return (rel.from_ if side == "from" else rel.to).types
    return []


def _is_noise_name(name: str) -> bool:
    """Report whether a name is a bare quantity or phrase fragment rather than an entity.

    @param name (str): the candidate entity name.
    @return (bool): True when the name should not become an entity.
    """
    text = name.strip()
    if not text:
        return True
    if _is_long_name(text):
        return True
    return _LETTER.search(text) is None


def _is_long_name(name: str) -> bool:
    """Report whether a name has more than six words, too many for an entity name.

    @param name (str): the candidate entity name.
    @return (bool): True when the name is too long to become an entity.
    """
    return len(name.split()) > 6


def _dropped(warnings: list[InsertWarning], kind: str, exc: ValidationError, rtype: str | None = None) -> None:
    """Record that one invalid extracted item was dropped instead of failing the whole insert.

    @param warnings (list[InsertWarning]): the warning list to append to.
    @param kind (str): the kind of item dropped.
    @param exc (ValidationError): why the item was invalid.
    @param rtype (str | None): the relation type of a dropped relation or decision step, so a reserved one gets
        the dropped_reserved_relation code.
    @return (None): nothing.
    """
    code = "dropped_reserved_relation" if rtype is not None and _is_reserved(rtype) else "extraction_partial_failure"
    warnings.append(InsertWarning(code=code, message=f"dropped an extracted {kind}: {exc}"))


def _is_reserved(rtype: str) -> bool:
    """Report whether an extracted relation type names one of SelfGraph's internal edge types.

    @param rtype (str): the type as the model wrote it.
    @return (bool): True for a reserved type such as CONSIDERED.
    """
    try:
        return _ids.normalize_rel_type(rtype) in EDGE_TYPES
    except ValidationError:
        return False


def _checked_output(result: object, schema: type[BaseModel], kind: str) -> BaseModel:
    """Validate an LLM client's reply for one extraction pass against that pass's output model.

    @param result (object): what the client returned.
    @param schema (type[BaseModel]): the expected output model.
    @param kind (str): the extraction pass, such as "relations", for the message.
    @return (BaseModel): the validated output.
    """
    if isinstance(result, schema):
        result = result.model_dump(warnings=False)
    head = f"LLM client returned an invalid result for the {kind} pass"
    if (isinstance(result, Mapping) and kind not in result) or (
        hasattr(result, "__dict__") and not hasattr(result, kind)
    ):
        raise ExtractionError(f"{head}: {kind}: field required", code="invalid_llm_output")
    value = result.get(kind) if isinstance(result, Mapping) else getattr(result, kind, [])
    if not isinstance(value, (list, tuple)):
        raise ExtractionError(f"{head}: {kind}: expected array", code="invalid_llm_output")
    try:
        return schema.model_validate(result, from_attributes=True)
    except PydanticValidationError as exc:
        raise ExtractionError(f"{head}: {issue_line(exc.errors()[0])}", code="invalid_llm_output") from exc


class _WarningSink:
    def pop_warnings(self) -> list[InsertWarning]:
        """Return and clear warnings accumulated during the last ``extract`` call.

        @return (list[InsertWarning]): the warnings.
        """
        out = self._warnings
        self._warnings = []
        return out


class LLMExtractor(_WarningSink):
    def __init__(
        self,
        llm: LLMClient | str | None,
        *,
        prompts: ExtractionPrompts | None = None,
        instructions: ExtractionInstructions | None = None,
        call_prompts: ExtractionPrompts | None = None,
        call_instructions: ExtractionInstructions | None = None,
        schema: Schema | None = None,
        source_id: str | None = None,
        chunking: Chunking = "tokens",
        llm_tasks: LLMTasks | None = None,
        sizes: tuple[int, int] | None = None,
        stored: Callable[[list[str]], Awaitable[list[str]]] | None = None,
    ) -> None:
        check_prompts(prompts)
        check_prompts(call_prompts)
        self._llm = resolve_llm(llm) if isinstance(llm, str) else llm
        tasks = check_llm_tasks(llm_tasks)
        self._models = extraction_models(tasks, self._llm, llm)
        self._quoted = {name for name in _QUOTED if tasks.get(name, {}).get("quotes")}
        self._schema = schema
        self._source_id = source_id
        self._chunking = chunking
        self._sizes = sizes
        self._stored = stored
        self._client_prompts = prompts
        self._client_instructions = instructions
        self._call_prompts = call_prompts
        self._call_instructions = call_instructions
        self._warnings: list[InsertWarning] = []
        self.held: frozenset[str] | None = None
        self.held_titles: frozenset[str] = frozenset()
        self.held_facts: list[HeldFact] = []
        entity_catalog, relation_catalog = render_schema_catalog(schema) if schema is not None else ("", "")
        self._catalogs = {"entities": entity_catalog, "relations": relation_catalog}

    def _messages(self, object_type: str, text: str) -> tuple[str, str]:
        template = effective_prompt(object_type, client_prompts=self._client_prompts, call_prompts=self._call_prompts)
        instruction = effective_instruction(
            object_type, client_instructions=self._client_instructions, call_instructions=self._call_instructions
        )
        catalog = self._catalogs.get(object_type, "")
        if catalog:
            instruction = f"{instruction}\n\n{catalog}" if instruction else catalog
        if object_type in self._quoted:
            instruction = f"{instruction}\n\n{QUOTE_INSTRUCTION}" if instruction else QUOTE_INSTRUCTION
        return render(template, text=text, instructions=instruction, name=object_type)

    def settings(self) -> dict[str, Any]:
        """Describe what decides this extractor's output: each pass's model id and its prompts around the text.

        @return (dict[str, Any]): each pass's model id and rendered prompts, or None for a disabled pass.
        """
        return {
            kind: None
            if model is None
            else {
                "model": model_id if isinstance(model_id := getattr(model, "model_id", None), str) else None,
                "prompts": list(self._messages(kind, "")),
            }
            for kind, model in self._models.items()
        }

    def _grounded(self, items: list[Any], kind: str, chunk: Chunk, chunk_id: str | None) -> list[Any]:
        """Keep the items of one reply whose quote the chunk holds, citing it, and hold the others.

        @param items (list[Any]): the extracted items, each with the quote the model gave.
        @param kind (str): the extraction pass.
        @param chunk (Chunk): the chunk the model read, without a repeated table header.
        @param chunk_id (str | None): the chunk's id, or None without a source.
        @return (list[Any]): the items to store.
        """
        from ..provenance import locate_quote

        kept = []
        for item in items:
            quote = (item.quote or "").strip()
            found = locate_quote(chunk.text, quote) if len(quote) >= _MIN_QUOTE else None
            if found is None:
                payload = json.dumps([item.quote, item.model_dump(exclude={"quote"})], ensure_ascii=False, default=str)
                given, fact = json.loads(_ids._SURROGATE.sub("\ufffd", payload))
                self.held_facts.append(
                    HeldFact(
                        kind=_QUOTED[kind][1],
                        reason="quote_not_found"
                        if len(quote) >= _MIN_QUOTE
                        else "quote_too_short"
                        if quote
                        else "quote_missing",
                        quote=given,
                        fact=fact,
                        source_id=self._source_id,
                        chunk_id=chunk_id,
                    )
                )
                continue
            start, end, alignment = found
            if chunk_id is not None and self._source_id is not None:
                item = item.model_copy()
                item._evidence = EvidenceInput(
                    source_id=self._source_id,
                    chunk_id=chunk_id,
                    quote=chunk.text[start:end],
                    start_offset=chunk.start_offset + start,
                    end_offset=chunk.start_offset + end,
                    alignment=alignment,
                )
            kept.append(item)
        return kept

    async def extract(self, document: ParsedDocument) -> Extraction:
        self._warnings = []
        self.held_facts = []
        chunks = chunk_by(document.text, self._chunking, self._sizes)
        if not chunks:
            return Extraction()

        raw_entities: list[EntityOut] = []
        raw_relations: list[RelationOut] = []
        raw_preferences: list[PreferenceOut] = []
        raw_decisions: list[DecisionOut] = []

        kinds = [
            ("entities", EntitiesOut, raw_entities),
            ("relations", RelationsOut, raw_relations),
            ("preferences", PreferencesOut, raw_preferences),
            ("decisions", DecisionsOut, raw_decisions),
        ]

        kinds = [
            (kind, _QUOTED[kind][0] if kind in self._quoted else schema, sink)
            for kind, schema, sink in kinds
            if self._models[kind] is not None
        ]
        if not kinds:
            return Extraction()

        for kind, *_ in kinds:
            self._messages(kind, "")
        concurrency = getattr(self._llm, "concurrency", None)
        chunks_at_once = concurrency if type(concurrency) is int and concurrency > 0 else LLM_CONCURRENCY
        gate = asyncio.Semaphore(chunks_at_once * len(kinds))
        version = None if self._source_id is None else _ids.text_version_id(self._source_id, document.text, self._sizes)

        busy = []

        def chunk_id(chunk) -> str | None:
            return None if version is None else _ids.chunk_id(version, chunk.index)

        async def run(chunk, kind: str, schema: type[BaseModel]) -> list | InsertWarning:
            model = self._models[kind]
            if model is None:
                raise ExtractionError(f"no model is set for {kind} extraction")
            async with gate:
                if len(chunks) > 1 and kind == kinds[0][0]:
                    _log.info("extracting chunk %d/%d", chunk.index + 1, len(chunks))
                try:
                    system, user = self._messages(kind, chunk.text)
                    result = await traced(
                        "selfgraph.llm",
                        llm_attributes("extraction", model),
                        model.generate(system=system, user=user, output=schema),
                    )
                    return getattr(_checked_output(result, schema, kind), kind)
                except (ExtractionError, SetupError):
                    raise
                except Exception as exc:  # noqa: BLE001
                    busy.append(rate_limited(exc))
                    return InsertWarning(
                        code="extraction_partial_failure",
                        message=(
                            f"{kind} extraction failed on chunk {chunk.index}: "
                            f"{summarize_error(exc, getattr(model, 'base_url', None))}"
                        ),
                        source_id=self._source_id,
                        chunk_id=chunk_id(chunk),
                    )

        tasks = [asyncio.ensure_future(run(chunk, kind, schema)) for chunk in chunks for kind, schema, _ in kinds]
        try:
            outcomes = iter(await asyncio.gather(*tasks))
        except BaseException:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            raise
        for chunk in chunks:
            cid = chunk_id(chunk)
            for kind, _schema, sink in kinds:
                outcome = next(outcomes)
                if isinstance(outcome, InsertWarning):
                    self._warnings.append(outcome)
                    continue
                if kind in self._quoted:
                    span = document.text[chunk.start_offset : chunk.end_offset]
                    outcome = self._grounded(outcome, kind, replace(chunk, text=span), cid)
                elif cid is not None:
                    outcome = [item.model_copy() for item in outcome]
                    for item in outcome:
                        item._evidence = EvidenceInput(source_id=self._source_id, chunk_id=cid)
                sink.extend(outcome)

        failed = len(self._warnings)
        lost: list[list[str]] = []
        titles: list[str] = []
        stored = await self._stored_names(raw_entities, raw_relations, raw_decisions)
        facts = self._assemble(
            raw_entities,
            raw_relations,
            raw_preferences,
            raw_decisions,
            self._warnings,
            self._schema,
            lost,
            stored,
            titles,
        )
        whole = failed or not all(lost)
        self.held = None if whole else frozenset(_norm(name) for names in lost for name in names)
        self.held_titles = frozenset(map(_norm, titles))
        if failed and not (facts.entities or facts.relations or facts.preferences or facts.decisions):
            raise ExtractionError(
                f"extraction failed for the whole input ({failed} of {len(tasks)} LLM calls failed); "
                f"first: {self._warnings[0].message}",
                code="llm_rate_limited" if all(busy) else None,
            )
        log_partial_failures(self._warnings)
        if self.held_facts:
            _log.warning("held %d extracted fact(s) whose quote failed the check", len(self.held_facts))
        _log.debug(
            "LLM extraction: %d entities, %d relations from %d chunks (%d warnings)",
            len(facts.entities),
            len(facts.relations),
            len(chunks),
            len(self._warnings),
        )
        return facts

    async def _stored_names(
        self, entities: list[EntityOut], relations: list[RelationOut], decisions: list[DecisionOut]
    ) -> frozenset[str]:
        """Ask which endpoint names the entity pass did not list, on a side the schema allows one type on, are stored.

        @param entities (list[EntityOut]): the extracted entities.
        @param relations (list[RelationOut]): the extracted relations.
        @param decisions (list[DecisionOut]): the extracted decisions, whose steps are relations.
        @return (frozenset[str]): the lowercased names a stored entity has as its name or an alias.
        """
        if self._stored is None or self._schema is None:
            return frozenset()
        listed = {_norm(name) for ent in entities for name in [ent.name, *(ent.aliases or [])]}
        ends = [*relations, *(step for dec in decisions for step in dec.steps)]
        names = {
            name.strip()
            for rel in ends
            for side, name in (("from", rel.from_name), ("to", rel.to_name))
            if name.strip() and _norm(name) not in listed and len(_endpoint_types(self._schema, rel.type, side)) == 1
        }
        return frozenset(map(_norm, await self._stored(sorted(names)))) if names else frozenset()

    @staticmethod
    def _assemble(
        raw_entities: list[EntityOut],
        raw_relations: list[RelationOut],
        raw_preferences: list[PreferenceOut],
        raw_decisions: list[DecisionOut],
        warnings: list[InsertWarning] | None = None,
        schema: Schema | None = None,
        lost: list[list[str]] | None = None,
        stored: frozenset[str] = frozenset(),
        titles: list[str] | None = None,
    ) -> Extraction:
        """Resolve extracted names to ids and assemble deduplicated facts, dropping invalid items.

        @param raw_entities (list[EntityOut]): the extracted entities.
        @param raw_relations (list[RelationOut]): the extracted relations, by name.
        @param raw_preferences (list[PreferenceOut]): the extracted preferences, by name.
        @param raw_decisions (list[DecisionOut]): the extracted decisions, by name.
        @param warnings (list[InsertWarning] | None): receives one warning per dropped invalid item, and a
            rows_folded warning per relation id, with the schema's types, whose rows give it two event times or two
            values for one property.
        @param schema (Schema | None): endpoint types for resolving ambiguous names, and the types relation ids use.
        @param lost (list[list[str]] | None): receives, per relation, preference, or decision dropped with a warning,
            the names of it that did resolve, or for a decision whose actor was dropped its other names, if any.
        @param stored (frozenset[str]): the lowercased names a stored entity has, which keep the Thing fallback.
        @param titles (list[str] | None): receives the title of each decision whose actor was dropped.
        @return (Extraction): the assembled facts.
        """
        sink = warnings if warnings is not None else []
        lost = lost if lost is not None else []
        registry: dict[str, EntityInput] = {}
        canonical: dict[bool, tuple[str, dict[str, list[EntityInput]]]] = {}
        rejected: set[str] = set()
        journal: list[tuple[str, EntityInput]] = []

        def tagged(items: list) -> Iterator[Any]:
            """Yield each item, then tie the warnings it caused to the chunk it came from.

            @param items (list): the extracted items, each with the evidence of its chunk when known.
            @return (Iterator[Any]): the items in order.
            """
            for item in items:
                start = len(sink)
                yield item
                evidence = getattr(item, "_evidence", None)
                if evidence is None:
                    continue
                for at in range(start, len(sink)):
                    if sink[at].chunk_id is None:
                        sink[at] = sink[at].model_copy(
                            update={"source_id": evidence.source_id, "chunk_id": evidence.chunk_id}
                        )

        def noise(name: str) -> bool:
            """Report whether a name is noise, warning once for a name dropped only for being too long.

            @param name (str): the extracted name.
            @return (bool): True when the name should not become an entity.
            """
            if not _is_noise_name(name):
                return False
            key = _norm(name)
            if _is_long_name(name) and key not in rejected:
                rejected.add(key)
                sink.append(
                    InsertWarning(
                        code="extraction_partial_failure",
                        message=f"dropped an extracted entity: name {name.strip()!r} has more than 6 words",
                    )
                )
            return True

        def admit(ent: EntityInput) -> bool:
            try:
                _validate_entity_identity(_ids.entity_id(ent.type, ent.name), ent.type, ent.name)
            except ValidationError as exc:
                _dropped(sink, "entity", exc)
                return False
            return True

        def register(key: str, ent: EntityInput) -> None:
            """Add an entity to the registry and to the index of canonical names.

            @param key (str): the entity id the registry stores it under.
            @param ent (EntityInput): the entity to register.
            @return (None): nothing.
            """
            _, names = canonical.setdefault(_ids._is_org_type(ent.type), (ent.type, {}))
            names.setdefault(_ids._canonical_name(ent.type, ent.name), []).append(ent)
            registry[key] = ent
            journal.append((key, ent))

        def rollback(mark: int) -> None:
            """Unregister the entities added since a journal position, so a dropped item leaves none behind.

            @param mark (int): the journal length taken before the item resolved its names.
            @return (None): nothing.
            """
            while len(journal) > mark:
                key, ent = journal.pop()
                del registry[key]
                org = _ids._is_org_type(ent.type)
                names = canonical[org][1]
                name = _ids._canonical_name(ent.type, ent.name)
                names[name].pop()
                if not names[name]:
                    del names[name]
                if not names:
                    del canonical[org]

        def matching(name: str) -> list[EntityInput]:
            """List the registered entities whose canonical name equals the canonical form of ``name``.

            @param name (str): the extracted name to look up.
            @return (list[EntityInput]): every registered entity that matches, across entity types.
            """
            if not registry:
                return []
            _ids._require_str("entity name", name)
            return [e for type_, names in canonical.values() for e in names.get(_ids._canonical_name(type_, name), [])]

        for ent in tagged(raw_entities):
            if not admit(ent) or noise(ent.name):
                continue
            key = _ids.entity_id(ent.type, ent.name)
            clean_aliases = []
            for alias in ent.aliases or []:
                try:
                    _ids._require_no_control("entity alias", alias)
                    clean_aliases.append(alias)
                except ValidationError as exc:
                    _dropped(sink, "alias", exc)
            if key not in registry:
                register(key, EntityInput(type=ent.type, name=ent.name, aliases=[]))
            registry[key].aliases = list(dict.fromkeys([*registry[key].aliases, *clean_aliases]))
        aliased = stored | {_norm(alias) for ent in registry.values() for alias in ent.aliases}

        def resolve(name: str | None, types: list[str] | None = None) -> str | None:
            """Resolve an extracted name to one registered entity id, registering a fallback entity when none match.

            @param name (str | None): the extracted name.
            @param types (list[str] | None): the endpoint types that narrow several matches to one; a fallback takes the
                only one, unless a listed or stored entity has the name as its name or an alias, and is a Thing else.
            @return (str | None): the entity id, or None when the name is blank, invalid, or matches several types.
            """
            if name is None or not name.strip():
                return None
            key = _norm(name)
            try:
                matches = matching(name)
                if len(matches) > 1 and types:
                    matches = [e for e in matches if _norm(e.type) in {_norm(t) for t in types}] or matches
            except ValidationError as exc:
                if key not in rejected:
                    rejected.add(key)
                    _dropped(sink, "entity", exc)
                return None
            if len(matches) > 1:
                rejected.add(key)
                sink.append(
                    InsertWarning(
                        code="extraction_partial_failure",
                        message=f"unresolved extracted entity reference {name!r}: multiple entity types match",
                    )
                )
                return None
            ent = matches[0] if matches else None
            if ent is None:
                if key in rejected or noise(name):
                    return None
                fallback = types[0] if types is not None and len(types) == 1 and key not in aliased else _FALLBACK_TYPE
                ent = EntityInput(type=fallback, name=name.strip())
                if not admit(ent):
                    rejected.add(key)
                    return None
                register(_ids.entity_id(ent.type, ent.name), ent)
            return _ids.entity_id(ent.type, ent.name)

        def hold(ends: list[tuple[str | None, str | None]]) -> None:
            """Note the resolved names of an item that a name dropped with a warning keeps out of the facts.

            @param ends (list[tuple[str | None, str | None]]): each name of the item with the id it resolved to.
            @return (None): nothing.
            """
            if any(eid is None and name is not None and _norm(name) in rejected for name, eid in ends):
                lost.append([name for name, eid in ends if name is not None and eid is not None])

        relations: dict[str, RelationInput] = {}
        rows: dict[str, int] = {}
        clashed: set[str] = set()

        def overwrites(held: RelationInput, props: Mapping[str, Any], event_time: datetime | None) -> bool:
            """Report whether a row gives a relation another event time or another value for one of its properties.

            @param held (RelationInput): the relation as stored so far.
            @param props (Mapping[str, Any]): the row's properties.
            @param event_time (datetime | None): the row's event time.
            @return (bool): True when storing the row replaces a value the relation holds.
            """
            if event_time is not None and held.event_time is not None and held.event_time != event_time:
                return True
            return any(
                key in held.properties and not _json_equal(held.properties[key], value) for key, value in props.items()
            )

        def add_relation(from_id: str, rtype: str, to_id: str, props=None, event_time=None, evidence=None) -> str:
            rid = _ids.relation_id(from_id, rtype, to_id)
            _reject_reserved_rel_type(_ids.normalize_rel_type(rtype), rtype)
            props = dict(props or {})
            for key in list(props):
                if not key.strip():
                    try:
                        _require_json_mapping("properties", {key: props[key]})
                    except ValidationError as exc:
                        _dropped(sink, "relation property", exc)
                    del props[key]
            _ids._reject_proto_keys(props)
            _ids._require_clean_json("relation property", props)
            if rid not in relations:
                relations[rid] = RelationInput(from_entity=from_id, type=rtype, to_entity=to_id)
            relation = relations[rid]
            if overwrites(relation, props, event_time):
                clashed.add(rid)
            relation.properties.update(props)
            if event_time is not None:
                relation.event_time = event_time
            if evidence is not None and evidence not in relation.evidence:
                relation.evidence.append(evidence)
            return rid

        promoted: list[PreferenceOut] = []
        promoted_ends: list[tuple[str, str]] = []
        for rel in tagged(raw_relations):
            from_id = resolve(rel.from_name, _endpoint_types(schema, rel.type, "from"))
            to_id = resolve(rel.to_name, _endpoint_types(schema, rel.type, "to"))
            if from_id and to_id:
                try:
                    stance = preference_stance_of(_ids.normalize_rel_type(rel.type))
                    value = registry.get(to_id)
                    if stance is not None and value is not None and value.type != _FALLBACK_TYPE:
                        key = lower(canonical_entity_type(value.type, schema))
                        pref = PreferenceOut(subject_name=rel.from_name, stance=stance, key=key, value_name=rel.to_name)
                        pref._evidence = rel._evidence
                        promoted.append(pref)
                        promoted_ends.append((from_id, to_id))
                        continue
                    rid = add_relation(
                        from_id, rel.type, to_id, rel.properties, _lenient_event_time(rel.event_time), rel._evidence
                    )
                    rows[rid] = rows.get(rid, 0) + 1
                except ValidationError as exc:
                    _dropped(sink, "relation", exc, rel.type)
                    lost.append([rel.from_name, rel.to_name])
            else:
                hold([(rel.from_name, from_id), (rel.to_name, to_id)])

        preferences: dict[str, PreferenceInput] = {}
        stated: set[tuple[str, str, str]] = set()
        for index, pref in enumerate(tagged([*raw_preferences, *promoted])):
            mark = len(journal)
            is_promoted = index >= len(raw_preferences)
            if is_promoted:
                subject_id, value_id = promoted_ends[index - len(raw_preferences)]
            else:
                subject_id = resolve(pref.subject_name)
                value_id = resolve(pref.value_name)
                if not (subject_id and value_id):
                    rollback(mark)
                    hold([(pref.subject_name, subject_id), (pref.value_name, value_id)])
                    continue
            if is_promoted and (subject_id, pref.stance, value_id) in stated:
                continue
            try:
                _validate_strength(pref.strength)
                pid = _ids.preference_id(subject_id, pref.stance, pref.key, value_id)
            except ValidationError as exc:
                rollback(mark)
                _dropped(sink, "preference", exc)
                lost.append([pref.subject_name, pref.value_name])
                continue
            stated.add((subject_id, pref.stance, value_id))
            if pid not in preferences:
                preferences[pid] = PreferenceInput(
                    subject_entity=subject_id,
                    stance=pref.stance,
                    key=pref.key,
                    value_entity=value_id,
                    about_entity=resolve(pref.about_name),
                    strength=pref.strength,
                )

        decisions: dict[str, DecisionTraceInput] = {}
        for dec in tagged(raw_decisions):
            mark = len(journal)
            actor_id = resolve(dec.actor_name)
            named = [dec.outcome_name, *(n for s in dec.steps for n in (s.from_name, s.to_name))]
            if dec.actor_name is not None and actor_id is None and _norm(dec.actor_name) in rejected:
                if titles is not None:
                    titles.append(dec.title)
                if others := [name for name in named if name is not None]:
                    lost.append(others)
                continue
            try:
                _require_optional_text("decision summary", dec.summary, lines=True)
                _require_optional_text("decision rationale", dec.rationale, lines=True)
                tid = _ids.decision_id(actor_id, dec.title)
            except ValidationError as exc:
                rollback(mark)
                _dropped(sink, "decision", exc)
                lost.append([name for name in (dec.actor_name, *named) if name is not None])
                continue
            step_ids: list[str] = []
            for step in dec.steps:
                from_id = resolve(step.from_name, _endpoint_types(schema, step.type, "from"))
                to_id = resolve(step.to_name, _endpoint_types(schema, step.type, "to"))
                if from_id and to_id:
                    try:
                        step_ids.append(add_relation(from_id, step.type, to_id, evidence=dec._evidence))
                    except ValidationError as exc:
                        _dropped(sink, "decision step", exc, step.type)
                        lost.append([step.from_name, step.to_name])
                else:
                    hold([(step.from_name, from_id), (step.to_name, to_id)])
            if tid not in decisions:
                decisions[tid] = DecisionTraceInput(
                    title=dec.title,
                    steps=step_ids,
                    actor_entity=actor_id,
                    summary=dec.summary,
                    rationale=dec.rationale,
                    outcome_entity=resolve(dec.outcome_name),
                    alternative_entities=[a for a in (resolve(n) for n in dec.alternative_names) if a],
                    status=dec.status,
                )

        facts = Extraction(
            entities=list(registry.values()),
            relations=list(relations.values()),
            preferences=list(preferences.values()),
            decisions=list(decisions.values()),
        )
        cited = {eid for rel in relations.values() for eid in (rel.from_entity, rel.to_entity)}
        ends = Extraction(entities=[ent for eid, ent in registry.items() if eid in cited], relations=facts.relations)
        groups: dict[str, list[str]] = {}
        for rid, rel in zip(relations, canonicalize_types(ends, schema).relations, strict=True):
            groups.setdefault(_ids.relation_id(rel.from_entity, rel.type, rel.to_entity), []).append(rid)
        for key, members in groups.items():
            if any(rid in clashed for rid in members) or any(
                overwrites(relations[a], relations[b].properties, relations[b].event_time)
                for a, b in combinations(members, 2)
            ):
                sink.append(fold_warning("relation", key, sum(rows.get(rid, 0) for rid in members)))
        return facts
