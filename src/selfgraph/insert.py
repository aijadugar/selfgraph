from __future__ import annotations

import asyncio
import json
import logging
import os
from collections.abc import Callable, Iterable, Mapping
from datetime import date
from functools import partial
from typing import TYPE_CHECKING, Any, Literal, cast, get_args

from typing_extensions import Unpack

from . import _ops
from ._execution import _store_call
from ._ops import _require_bool, _require_json_mapping, _require_optional_text, parse_time
from ._redact import Redact, Redactor, redacted_warning, redactor
from ._serde import L_EVIDENCE, L_SOURCE_VERSION, _stored_json, now
from ._telemetry import counted
from ._tracing import insert_attributes, sync_attributes, traced_method
from .code._index import _held_sources, _retired
from .errors import ExtractionError, SelfGraphError, ValidationError
from .extraction.chunking import Chunking, chunk_sizes, require_chunking
from .extraction.extractor import LLMExtractor
from .ids import (
    _require_id_size,
    _require_str,
    _unstorable,
    content_hash,
    normalize_source_text,
    text_digest,
    text_version_id,
    type_name,
)
from .llm.base import summarize_error
from .models import (
    Extraction,
    ExtractionInstructions,
    ExtractionPrompts,
    HeldFact,
    InsertResult,
    InsertWarning,
    JsonValue,
    ParsedDocument,
    SourceDiff,
    SyncedSource,
    SyncResult,
    WaitingSource,
    _NoOptions,
    as_input,
    check_options,
    tool_signatures,
)
from .provenance import applied_fields, check_quotes, find_moves, move_source, version_fields
from .resolution import EntityResolver, ResolverMode
from .schema import ContradictionMode, Schema, SchemaMode, as_schema, require_schema_for_mode
from .tiers import ExtractionTier

if TYPE_CHECKING:
    from .client import SelfGraph

__all__ = ["Insert"]

_log = logging.getLogger(__name__)
_SYNC_PAGE = 100
_STOPS_SYNC = frozenset({"llm_auth_failed", "llm_model_not_found", "missing_package"})


@tool_signatures
class Insert:
    def __init__(self, client: SelfGraph) -> None:
        self._c = client

    async def _extract(self, extractor, document: ParsedDocument) -> Extraction:
        try:
            return await extractor.extract(document)
        except SelfGraphError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise ExtractionError(f"extraction failed: {exc}") from exc

    async def text(
        self,
        text: str,
        *,
        source_id: str | None = None,
        event_time: date | str | None = None,
        metadata: dict[str, JsonValue] | None = None,
        instructions: ExtractionInstructions | Mapping[str, Any] | None = None,
        prompts: ExtractionPrompts | Mapping[str, Any] | None = None,
        schema: Schema | Mapping[str, Any] | None = None,
        schema_mode: SchemaMode | None = None,
        resolver: EntityResolver | ResolverMode | None = None,
        contradiction: ContradictionMode | None = None,
        extraction: ExtractionTier | None = None,
        replace_source: bool = False,
        chunking: Chunking = "tokens",
        chunk_size: int | None = None,
        chunk_overlap: int | None = None,
        facts: Extraction | Mapping[str, Any] | Literal["later"] | None = None,
        redact: Redact | None = None,
        force: bool = False,
        restate: bool = True,
        **options: Unpack[_NoOptions],
    ) -> InsertResult:
        """Extract and upsert text facts; content.upsert_text and insert.upsert_text are aliases of insert.text.

        With replace_source, the text is the new content of source_id: every current relation that only older
        versions of the source stated, and that this text no longer yields, is retired (invalidated_at set, nothing
        deleted, still visible to as_of), and the result's source_diff lists what was kept, added, and retired. Facts
        given with a text the source held before restate it, so what they no longer state is retired the same way.
        Text that a current, complete version of source_id already holds, with the same event_time and metadata and
        extracted with the same extraction settings, is not extracted or written again (with replace_source, only when
        that version is the only current one); the result has a source_unchanged warning, unless force is set.

        Args:
            text: the text.
            source_id: the stable id of the source the text comes from; without one it is text:<digest of the text>.
            event_time: Default event time for the extracted facts.
            metadata: Extra properties to store on the source.
            instructions: Domain guidance for extraction, defaulting to the graph's guidance.
            prompts: Extraction template overrides, defaulting to the graph's templates.
            schema: The schema for this call, defaulting to the graph's schema.
            schema_mode: How to handle facts outside the schema, defaulting to the graph's mode.
            resolver: Entity matching policy, defaulting to the graph's policy.
            contradiction: Conflict handling policy, defaulting to the graph's policy.
            extraction: "off", "regex", "spacy", or "llm" for this call, defaulting to the graph's tier.
            replace_source: treat the text as a replacement of source_id's earlier versions.
            chunking: "tokens", or "markdown" to split on headings and keep each chunk's section.
            chunk_size: the maximum tokens per chunk, None for 512. A size other than the default makes the text a
                version of its own, next to the one chunked another way; with replace_source it retires that one.
            chunk_overlap: the tokens consecutive chunks share, None for min(64, chunk_size // 4).
            facts: entities, relations, preferences, and decisions to store with the text instead of extracting
                them; the text is still recorded as the source, and evidence without a source_id cites it. Facts
                whose extraction_fingerprint matches this call's extraction settings are stored as an extraction of
                the text, so a later insert.text or sync of the same text finds it unchanged.
            redact: True to mask private blocks and secrets in the text and evidence quotes with the shared patterns,
                False for none, or extra regular expressions; None uses the graph's setting.
            force: extract the text again even when source_id already holds it with the same event_time, metadata, and
                extraction settings.
            restate: False on the last call of a version whose facts are written over several calls with the same
                text, so replace_source retires only what older versions stated and keeps what the earlier calls wrote;
                needs replace_source and facts.

        Returns:
            what was inserted, with source_diff when replace_source is set.
        """
        check_options(
            "insert.text",
            options,
            [
                "source_id",
                "event_time",
                "metadata",
                "instructions",
                "prompts",
                "schema",
                "schema_mode",
                "resolver",
                "contradiction",
                "extraction",
                "replace_source",
                "chunking",
                "chunk_size",
                "chunk_overlap",
                "facts",
                "redact",
                "force",
                "restate",
            ],
        )
        rules = self._rules(redact)
        async with self._c._writing():
            return await self._text(
                text,
                source_id=source_id,
                event_time=event_time,
                metadata=metadata,
                instructions=instructions,
                prompts=prompts,
                schema=schema,
                schema_mode=schema_mode,
                resolver=resolver,
                contradiction=contradiction,
                extraction=extraction,
                replace_source=replace_source,
                chunking=chunking,
                facts=facts,
                force=force,
                restate=restate,
                rules=rules,
                chunk_size=chunk_size,
                chunk_overlap=chunk_overlap,
            )

    def _rules(self, redact: Redact | None) -> Redactor | None:
        """Resolve a call's redact option against the graph's.

        @param redact (Redact | None): the call's option, or None for the graph's.
        @return (Redactor | None): the redactor, or None when redaction is off.
        """
        return self._c._redact if redact is None else redactor(redact)

    @traced_method("selfgraph.insert.text", insert_attributes)
    async def _text(
        self,
        text: str,
        *,
        source_id: str | None = None,
        event_time: date | str | None = None,
        metadata: dict[str, JsonValue] | None = None,
        instructions: ExtractionInstructions | Mapping[str, Any] | None = None,
        prompts: ExtractionPrompts | Mapping[str, Any] | None = None,
        schema: Schema | Mapping[str, Any] | None = None,
        schema_mode: SchemaMode | None = None,
        resolver: EntityResolver | ResolverMode | None = None,
        contradiction: ContradictionMode | None = None,
        extraction: ExtractionTier | None = None,
        replace_source: bool = False,
        chunking: Chunking = "tokens",
        facts: Extraction | Mapping[str, Any] | Literal["later"] | None = None,
        restated: bool = False,
        force: bool = False,
        restate: bool = True,
        rules: Redactor | None,
        chunk_size: int | None = None,
        chunk_overlap: int | None = None,
    ) -> InsertResult:
        """Validate, extract, and write one text, as insert.text does inside its span.

        @param text (str): the text.
        @param restated (bool): the text restates its whole source, so replace_source retires what it no longer
            yields even when the text is unchanged; every other parameter, restate included, is insert.text's.
        @param rules (Redactor | None): masks the text and evidence quotes before anything else reads them.
        @return (InsertResult): what was inserted.
        """
        if resolver is not None:
            self._c._resolver_for(resolver)
        if extraction is not None:
            self._c._extraction_passes(extraction)
        if not isinstance(text, str):
            raise ValidationError(f"text must be a string, got {type_name(text)}")
        if _unstorable(text):
            raise ValidationError("text cannot contain NUL or unpaired surrogate characters")
        _require_optional_text("source_id", source_id)
        if source_id is not None:
            _require_id_size("source", source_id)
        _require_bool("replace_source", replace_source)
        _require_bool("force", force)
        _require_bool("restate", restate)
        require_chunking(chunking)
        sizes = chunk_sizes(chunk_size, chunk_overlap)
        if replace_source and source_id is None:
            raise ValidationError("replace_source needs a source_id: it replaces that source's earlier versions")
        if not restate and (not replace_source or facts is None):
            raise ValidationError(
                "restate needs replace_source and facts: it finishes a version written over several insert.text calls",
                field="restate",
            )
        later = isinstance(facts, str)
        if later:
            per_call = (instructions, prompts, schema, schema_mode, resolver, contradiction, extraction)
            if facts != "later" or not restate or any(option is not None for option in per_call):
                raise ValidationError(
                    'facts takes the facts to store or "later", which uses the settings of the graph that builds them '
                    "and no instructions, prompts, schema, schema_mode, resolver, contradiction, extraction, or "
                    "restate",
                    field="facts",
                )
            facts = None
        metadata = _require_json_mapping("metadata", metadata)
        event_time = parse_time(event_time, "event_time")
        text = normalize_source_text(text)
        if not text.strip():
            raise ValidationError("text cannot be empty or whitespace")
        secrets = private = 0
        percent = None
        if rules is not None:
            whole = text
            text, secrets, private = rules.mask(whole)
            percent = rules.private_percent(whole) if private else None
        if source_id is None:
            source_id = f"text:{content_hash(text.encode('utf-8'))}"
        await self._c._ensure_ready()
        active_schema = as_schema(schema)
        require_schema_for_mode(
            self._c._schema_mode if schema_mode is None else schema_mode,
            self._c.schema if active_schema is None else active_schema,
        )
        instructions = as_input(ExtractionInstructions, instructions, "instructions")
        prompts = as_input(ExtractionPrompts, prompts, "prompts")
        if facts is not None:
            if instructions is not None or prompts is not None:
                raise ValidationError(
                    "instructions and prompts guide extraction, which facts skip; pass one or the other",
                    field="facts",
                )
            given, found, hidden = _masked(as_input(Extraction, _inherit_source(facts, source_id), "facts"), rules)
            given, missed = check_quotes(given, source_id, text, chunking, sizes)
            tier = fingerprint = None
            if given.extraction_fingerprint is not None:
                extractor = await self._c._build_extractor(
                    None,
                    None,
                    schema=active_schema,
                    source_id=source_id,
                    chunking=chunking,
                    sizes=sizes,
                    extraction=extraction,
                )
                tier = self._tier(extractor)
                fingerprint = _fingerprint(extractor, tier, chunking, sizes)
                if given.extraction_fingerprint != fingerprint:
                    tier = fingerprint = None
            return await self._c._apply_facts(
                given,
                source_id=source_id,
                parsed_text=text,
                media_type="text/plain",
                metadata=metadata,
                default_event_time=event_time,
                warnings=redacted_warning(secrets + found, private + hidden, percent) + missed,
                schema=active_schema,
                schema_mode=schema_mode,
                resolver=resolver,
                contradiction=contradiction,
                replace_source=replace_source,
                extracted=fingerprint is not None,
                extraction=tier,
                restated=replace_source and restate,
                chunking=chunking,
                fingerprint=fingerprint,
                sizes=sizes,
            )
        extractor = await self._c._build_extractor(
            instructions,
            prompts,
            schema=active_schema,
            source_id=source_id,
            chunking=chunking,
            sizes=sizes,
            extraction=extraction,
        )
        tier = self._tier(extractor)
        fingerprint = _fingerprint(extractor, tier, chunking, sizes)
        if not force:
            version = text_version_id(source_id, text, sizes)
            current, stored = await self._version(source_id, version)
            held = current == [version] if replace_source else version in current
            same = version_fields(metadata, event_time) == applied_fields(stored)
            whole = held and same and (await self._saved(stored, sizes) if later else _fresh(stored, fingerprint))
            if whole and not (replace_source and await self._stopped([source_id])):
                return _unchanged(source_id, version, await self._kept(source_id) if replace_source else None)
        if later:
            return await self._c._apply_facts(
                Extraction(),
                source_id=source_id,
                parsed_text=text,
                media_type="text/plain",
                metadata=metadata,
                default_event_time=event_time,
                warnings=redacted_warning(secrets, private),
                replace_source=replace_source,
                chunking=chunking,
                sizes=sizes,
                waits=True,
            )
        document = ParsedDocument(text=text, media_type="text/plain", metadata=dict(metadata or {}))
        facts, found, hidden = _masked(await self._extract(extractor, document), rules)
        facts, missed = check_quotes(facts, source_id, text, chunking, sizes)
        drain = getattr(extractor, "pop_warnings", None)
        warnings = [
            *(drain() if callable(drain) else []),
            *redacted_warning(secrets + found, private + hidden, percent),
            *missed,
        ]
        customized = instructions or prompts or self._c._instructions or self._c._prompts
        if customized and not isinstance(extractor, LLMExtractor):
            warnings.append(
                InsertWarning(
                    code="prompts_ignored",
                    message="instructions and prompts apply only to LLM extraction, and no LLM is configured",
                )
            )
        return await self._c._apply_facts(
            facts,
            source_id=source_id,
            parsed_text=text,
            media_type="text/plain",
            metadata=metadata,
            default_event_time=event_time,
            warnings=warnings,
            schema=active_schema,
            schema_mode=schema_mode,
            resolver=resolver,
            contradiction=contradiction,
            extracted=True,
            extraction=tier,
            replace_source=replace_source,
            restated=restated,
            chunking=chunking,
            fingerprint=fingerprint,
            held=extractor.held if isinstance(extractor, LLMExtractor) else None,
            held_titles=extractor.held_titles if isinstance(extractor, LLMExtractor) else frozenset(),
            held_facts=extractor.held_facts if isinstance(extractor, LLMExtractor) else (),
            sizes=sizes,
        )

    @_store_call
    @counted("insert.waiting")
    async def waiting(self, **options: Unpack[_NoOptions]) -> list[WaitingSource]:
        """List the sources insert.text saved with facts="later" whose facts still wait or failed, oldest save first.

        Returns:
            each source with its version, state, save time, and the error of a failed one.
        """
        check_options("insert.waiting", options, [])
        rows = await _ops.waiting_versions(await self._c._reader(), self._c.namespace)
        return [
            WaitingSource(
                source_id=row["source_id"],
                source_version=row["id"],
                state=row["facts_state"],
                since=row["facts_since"],
                error=_stored_json(row, "facts_json", {}, dict).get("error"),
            )
            for row in rows
        ]

    async def _llm_facts(
        self, text: str, source_id: str
    ) -> tuple[Extraction, list[InsertWarning], list[HeldFact]] | None:
        """Extract the facts of a text with the graph's LLM, when the graph extracts with one.

        @param text (str): the text.
        @param source_id (str): the source the text is recorded under.
        @return (tuple[Extraction, list[InsertWarning], list[HeldFact]] | None): the facts, the extraction warnings,
            and the facts held for their quote, or None when the graph has no LLM extraction.
        """
        extractor = await self._c._build_extractor(None, None, source_id=source_id)
        if not isinstance(extractor, LLMExtractor):
            return None
        facts = await self._extract(extractor, ParsedDocument(text=text, media_type="text/plain", metadata={}))
        return facts, extractor.pop_warnings(), extractor.held_facts

    async def _sync_page(
        self, page: list[tuple[str, str]], rules: Redactor | None, force: bool
    ) -> tuple[dict[str, str], dict[str, dict]]:
        """Mask the texts of some sources and read all their current versions at once.

        @param page (list[tuple[str, str]]): the source ids and texts.
        @param rules (Redactor | None): the rules that mask a text, or None to keep it.
        @param force (bool): whether every source is extracted again, so no version is read.
        @return (tuple[dict[str, str], dict[str, dict]]): the masked text of each source that is not blank, and the
            version node of each that has exactly one current version and nothing a stopped insert left.
        """
        masked = {k: text if rules is None else rules.mask(text)[0] for k, text in page if text.strip()}
        if force:
            return masked, {}
        single = await _ops.only_current_versions(await self._c._reader(), self._c.namespace, list(masked))
        for source_id in await self._stopped(list(single)):
            del single[source_id]
        return masked, single

    async def _stopped(self, source_ids: list[str]) -> set[str]:
        """Pick the sources that hold what a stopped insert left, which only another write clears.

        @param source_ids (list[str]): the source ids.
        @return (set[str]): the ids of those sources.
        """
        return await _ops.stopped_sources(await self._c._reader(), self._c.namespace, source_ids)

    async def _version(
        self, source_id: str, version: str, only: dict[str, Any] | None = None
    ) -> tuple[list[str], dict[str, Any]]:
        """Read a source's current versions and one stored version of it.

        @param source_id (str): the source id.
        @param version (str): the version id to read.
        @param only (dict[str, Any] | None): the source's only current version when just read, or None.
        @return (tuple[list[str], dict[str, Any]]): the current version ids, and the stored version, empty when absent.
        """
        if only is not None and only["id"] == version:
            return [version], only
        reader = await self._c._reader()
        current = await _ops.current_versions(reader, self._c.namespace, source_id)
        return current, await reader.get_node(self._c.namespace, L_SOURCE_VERSION, version) or {}

    async def _saved(self, stored: Mapping[str, Any], sizes: tuple[int, int] | None) -> bool:
        """Tell whether a stored source version has its facts or waits for them, so saving it again adds nothing.

        @param stored (Mapping[str, Any]): the stored version, empty when absent.
        @param sizes (tuple[int, int] | None): the chunk size and overlap, or None for the defaults.
        @return (bool): True for a waiting or failed version, and for a complete one with extracted facts, or with facts
            given with the text, which leave evidence and no fingerprint.
        """
        if not stored or stored.get("incomplete"):
            return _ops.waits(stored)
        if (done := stored.get("extraction_fingerprint")) is not None:
            return done not in {_fingerprint(None, "off", chunking, sizes) for chunking in get_args(Chunking)}
        equals = {"source_id": stored["source_id"], "source_version": stored["id"]}
        reader = await self._c._reader()
        return bool(await reader.match_nodes(self._c.namespace, L_EVIDENCE, equals=equals, limit=1))

    async def _kept(self, source_id: str) -> SourceDiff:
        """Diff a source that a skipped replace_source insert keeps as it is: every current relation it states is kept.

        @param source_id (str): the source id.
        @return (SourceDiff): the kept relation ids, with nothing added or retired.
        """
        reader = await self._c._reader()
        ns = self._c.namespace
        targets = await _ops.source_targets(reader, ns, source_id)
        relations = sorted(t for t in targets if t.lower().startswith("relation:"))
        return SourceDiff(kept=[t for t in relations if await _ops.get_relation_current(reader, ns, t) is not None])

    def _tier(self, extractor: object) -> str:
        """Name the extraction tier an extractor runs: custom for a caller's own, llm, or the NER engine.

        @param extractor (object): the extractor of the insert.
        @return (str): the tier.
        """
        if self._c._extractor is not None:
            return "custom"
        return "llm" if isinstance(extractor, LLMExtractor) else getattr(extractor, "tier", "custom")

    @traced_method("selfgraph.insert.sync", sync_attributes)
    async def sync(
        self,
        sources: Mapping[str, str | None],
        *,
        remove_missing: bool = False,
        folder: str | None = None,
        path: str | None = None,
        instructions: ExtractionInstructions | Mapping[str, Any] | None = None,
        prompts: ExtractionPrompts | Mapping[str, Any] | None = None,
        schema: Schema | Mapping[str, Any] | None = None,
        schema_mode: SchemaMode | None = None,
        resolver: EntityResolver | ResolverMode | None = None,
        contradiction: ContradictionMode | None = None,
        extraction: ExtractionTier | None = None,
        chunking: Chunking = "tokens",
        chunk_size: int | None = None,
        chunk_overlap: int | None = None,
        force: bool = False,
        redact: Redact | None = None,
        dry_run: bool = False,
        event_time: Mapping[str, date | str] | None = None,
        metadata: Mapping[str, dict[str, JsonValue]] | None = None,
        **options: Unpack[_NoOptions],
    ) -> SyncResult:
        """Sync a set of text sources into the graph, extracting only the sources whose text or extraction changed.

        A source whose only current version already has this exact text, extracted with the same extraction settings
        (extractor, model, prompts, instructions, schema, and chunking), is unchanged and costs no extraction and no
        write, unless a chunk of that version failed extraction and marked it incomplete. Any other source goes through
        insert.text with replace_source; one whose text is unchanged restates the source, so what the new extraction no
        longer yields is retired. An empty text, or one of only whitespace, retires its source as replace_source would
        retire it (invalidated_at set, nothing deleted), or adds a source_skipped warning when no version of it is
        current. With remove_missing, every other source an earlier sync with the same folder wrote is retired the same
        way, except that a new source with the text and extraction settings of exactly one of them, and no other
        event_time or metadata given, takes over its facts, with no extraction and the status moved; force, or another
        source with the same text, turns that off. A source that raises is reported as failed with a source_failed
        warning, the rest still run, and remove_missing then retires nothing. An LLM error every source would hit
        (llm_auth_failed, llm_model_not_found, missing_package) stops the sync and is raised once. With a path,
        remove_missing also retires nothing, with a folder_conflict warning, while a source it would retire was synced
        from another directory that still exists. Sources whose text is unchanged but whose extraction settings changed
        add one extraction_settings_changed warning. A source given an event_time or metadata that differs from the one
        it was last inserted with is not unchanged. The fact_retired_by_source warnings of a source are counted in one,
        and its source_diff lists the retired relations.

        Args:
            sources: each source id with its full text, empty to retire it; None leaves that source as it is.
            remove_missing: retire the sources an earlier sync with the same folder wrote that sources does not name.
            folder: the folder the sources come from, which scopes remove_missing; None is a folder of its own.
            path: the directory the sources were read from, stored on each source to tell two folders apart.
            instructions: Domain guidance for extraction, defaulting to the graph's guidance.
            prompts: Extraction template overrides, defaulting to the graph's templates.
            schema: The schema for this call, defaulting to the graph's schema.
            schema_mode: How to handle facts outside the schema, defaulting to the graph's mode.
            resolver: Entity matching policy, defaulting to the graph's policy.
            contradiction: Conflict handling policy, defaulting to the graph's policy.
            extraction: "off", "regex", "spacy", or "llm" for this call, defaulting to the graph's tier.
            chunking: how a changed source is chunked, as insert.text takes it.
            chunk_size: the maximum tokens per chunk of a changed source, as insert.text takes it.
            chunk_overlap: the tokens consecutive chunks share, as insert.text takes it.
            force: extract every given source again, even when its text and extraction settings are unchanged.
            redact: how each text is masked before it is hashed, stored, or sent to the LLM, as insert.text takes it.
            dry_run: report the status each source would get, with no extraction and no write.
            event_time: each source id with the default event time of its facts, as insert.text takes it.
            metadata: each source id with the extra properties to store on its source, as insert.text takes it.

        Returns:
            each source's status with its insert result or source diff, and every warning.
        """
        check_options(
            "insert.sync",
            options,
            [
                "remove_missing",
                "folder",
                "path",
                "instructions",
                "prompts",
                "schema",
                "schema_mode",
                "resolver",
                "contradiction",
                "extraction",
                "chunking",
                "chunk_size",
                "chunk_overlap",
                "force",
                "redact",
                "dry_run",
                "event_time",
                "metadata",
            ],
        )
        if not isinstance(sources, Mapping):
            raise ValidationError(f"sources must be a mapping of source id to text, got {type_name(sources)}")
        times = {k: parse_time(v, f"event_time[{k!r}]") for k, v in _per_source("event_time", event_time, sources)}
        extras = {
            k: _require_json_mapping(f"metadata[{k!r}]", v) for k, v in _per_source("metadata", metadata, sources)
        }
        _require_bool("remove_missing", remove_missing)
        if folder is not None:
            _require_str("folder", folder)
        if path is not None:
            _require_str("path", path)
        _require_bool("force", force)
        _require_bool("dry_run", dry_run)
        require_chunking(chunking)
        sizes = chunk_sizes(chunk_size, chunk_overlap)
        rules = self._rules(redact)
        for source_id, text in sources.items():
            _require_str("source_id", source_id)
            if text is not None and (not isinstance(text, str) or _unstorable(text)):
                raise ValidationError(f"sources[{source_id!r}] must be text without NUL characters")
        instructions = as_input(ExtractionInstructions, instructions, "instructions")
        prompts = as_input(ExtractionPrompts, prompts, "prompts")
        active = as_schema(schema)
        async with self._c._writing(checks=True):
            extractor = await self._c._build_extractor(
                instructions, prompts, schema=active, chunking=chunking, sizes=sizes, extraction=extraction
            )
            tier = self._tier(extractor)
            fingerprint = _fingerprint(extractor, tier, chunking, sizes)
            async with self._c._writing():
                pass
            ns = self._c.namespace
            synced: list[SyncedSource] = []
            warnings: list[InsertWarning] = []
            changed: list[str] = []
            stop: SelfGraphError | None = None
            given = sorted(
                (source_id, normalize_source_text(text)) for source_id, text in sources.items() if text is not None
            )

            def fresh(source_id: str, stored: Mapping[str, Any]) -> bool:
                """Tell whether a stored version has this sync's settings, and the event time and metadata given.

                @param source_id (str): the source id the event time and metadata are given for.
                @param stored (Mapping[str, Any]): the stored version, empty when there is none.
                @return (bool): True when the text need not be extracted again.
                """
                fields, applied = version_fields(extras.get(source_id), times.get(source_id)), applied_fields(stored)
                return _fresh(stored, fingerprint) and all(
                    source_id not in given_for or fields[key] == applied[key]
                    for key, given_for in (("event_time", times), ("metadata_json", extras))
                )

            moves: dict[str, str] = {}
            if remove_missing and not force:
                moves = await self._moves(given, sources, folder or "", path, sizes, rules, fresh)
            blank = [source_id for source_id, text in given if not text.strip()]
            held = await _held_sources(await self._c._reader(), ns, blank) if blank else set()
            masked_texts: dict[str, str] = {}
            single: dict[str, dict] = {}
            for position, (source_id, text) in enumerate(given, 1):
                if position % _SYNC_PAGE == 1:
                    page = given[position - 1 : position - 1 + _SYNC_PAGE]
                    masked_texts, single = await self._sync_page(page, rules, force)
                if not text.strip():
                    if source_id in held:
                        single.clear()
                        await self._remove(source_id, synced, warnings, active, contradiction, dry_run)
                    else:
                        message = f"{source_id} was skipped: it is empty"
                        warnings.append(InsertWarning(code="source_skipped", message=message, source_id=source_id))
                    continue
                masked = masked_texts[source_id]
                version = text_version_id(source_id, masked, sizes)
                old = moves.get(source_id)
                only = single.get(source_id)
                current, stored = await self._version(source_id, version, only)
                same = current == [version]
                whole = old is None and same and not force and fresh(source_id, stored)
                if whole and (stored is only or not await self._stopped([source_id])):
                    synced.append(SyncedSource(source_id=source_id, status="unchanged", source_version=version))
                    continue
                if dry_run and old is None:
                    status = "updated" if current else "added"
                    synced.append(SyncedSource(source_id=source_id, status=status, source_version=version))
                    continue
                single.clear()
                try:
                    if old is not None and (dry_run or await self._move(old, source_id, text_digest(masked, sizes))):
                        synced.append(
                            SyncedSource(source_id=source_id, status="moved", source_version=version, moved_from=old)
                        )
                        continue
                    _log.info("syncing %s (%d/%d)", source_id, position, len(given))
                    result = await self._text(
                        text,
                        source_id=source_id,
                        event_time=times.get(source_id),
                        metadata=extras.get(source_id),
                        instructions=instructions,
                        prompts=prompts,
                        schema=schema,
                        schema_mode=schema_mode,
                        resolver=resolver,
                        contradiction=contradiction,
                        extraction=extraction,
                        replace_source=True,
                        chunking=chunking,
                        restated=same,
                        force=True,
                        rules=rules,
                        chunk_size=chunk_size,
                        chunk_overlap=chunk_overlap,
                    )
                except Exception as exc:  # noqa: BLE001
                    if isinstance(exc, SelfGraphError) and exc.code in _STOPS_SYNC:
                        stop = exc
                        break
                    synced.append(SyncedSource(source_id=source_id, status="failed"))
                    message = f"{source_id} failed: {summarize_error(exc)}"
                    warnings.append(InsertWarning(code="source_failed", message=message, source_id=source_id))
                    continue
                status = "updated" if current else "added"
                synced.append(
                    SyncedSource(
                        source_id=source_id,
                        status=status,
                        source_version=result.source_version,
                        source_diff=result.source_diff,
                        result=result,
                    )
                )
                retired = len(result.source_diff.retired) if result.source_diff else 0
                warnings.extend(_retired(source_id, result.warnings, retired, "no longer states them"))
                before = stored.get("extraction_fingerprint")
                if same and not force and not stored.get("incomplete") and before and before != fingerprint:
                    changed.append(before)
            if changed:
                warnings.append(_settings_changed(changed, extractor, tier, chunking, sizes))
            key = folder or ""
            kept = [s.source_id for s in synced if s.status != "removed"]
            reader = await self._c._reader()
            stale = await _ops.unsynced_sources(reader, ns, kept, key, path)
            if not stale and await self._c._schema_pending(reader):
                stale = kept[:1]
            for batch in [] if dry_run else _ops._batches(stale):
                await self._c._in_tx(partial(_ops.mark_synced, ns=ns, source_ids=batch, folder=key, path=path))
            if stop is not None:
                raise stop
            if remove_missing and not any(s.status == "failed" for s in synced):
                reader = await self._c._reader()
                stored = await _ops.synced_sources(reader, ns, key)
                moved = {s.moved_from for s in synced}
                missing = [source_id for source_id in stored if source_id not in sources and source_id not in moved]
                other = _elsewhere(path, (stored[source_id] for source_id in missing))
                if other is not None:
                    message = (
                        f"remove_missing retired nothing: folder {key!r} was synced from {other}, which still exists, "
                        f"not from {path}"
                    )
                    warnings.append(InsertWarning(code="folder_conflict", message=message))
                live = await _held_sources(reader, ns, missing) if other is None else set()
                for source_id in (source_id for source_id in missing if source_id in live):
                    await self._remove(source_id, synced, warnings, active, contradiction, dry_run)
            return SyncResult(sources=sorted(synced, key=lambda s: s.source_id), warnings=warnings)

    async def _moves(
        self,
        given: list[tuple[str, str]],
        sources: Mapping[str, str | None],
        folder: str,
        path: str | None,
        sizes: tuple[int, int] | None,
        rules: Redactor | None,
        fresh: Callable[[str, Mapping[str, Any]], bool],
    ) -> dict[str, str]:
        """Find the new sources of a sync that have the text of a source remove_missing would retire.

        @param given (list[tuple[str, str]]): the source ids and normalized texts of the sync.
        @param sources (Mapping[str, str | None]): the sources as given, None for one left as it is.
        @param folder (str): the folder key.
        @param path (str | None): the directory the sync read the sources from.
        @param sizes (tuple[int, int] | None): the chunk size and overlap, or None for the defaults.
        @param rules (Redactor | None): the redactor, or None when redaction is off.
        @param fresh (Callable[[str, Mapping[str, Any]], bool]): whether a stored version has this sync's settings and
            the event time and metadata given for a source id.
        @return (dict[str, str]): each new source id with the id it moved from.
        """
        reader, ns = await self._c._reader(), self._c.namespace
        stored = await _ops.synced_sources(reader, ns, folder)
        gone = [source_id for source_id in stored if source_id not in sources]
        if not gone or _elsewhere(path, (stored[source_id] for source_id in gone)) is not None:
            return {}
        digests = {
            source_id: text_digest(text if rules is None else rules.mask(text)[0], sizes)
            for source_id, text in given
            if text.strip()
        }
        unread = [source_id for source_id, text in sources.items() if text is None]
        return await find_moves(reader, ns, digests, unread, gone, fresh)

    async def _move(self, old: str, new: str, digest: str) -> bool:
        """Move a source's text and facts to a new source id in one transaction, as move_source does.

        @param old (str): the source id that is gone.
        @param new (str): the source id that has its text now.
        @param digest (str): the text's digest.
        @return (bool): False when the stored versions changed so the move no longer fits.
        """
        return await self._c._in_tx(partial(move_source, ns=self._c.namespace, old=old, new=new, digest=digest))

    async def _remove(
        self,
        source_id: str,
        synced: list[SyncedSource],
        warnings: list[InsertWarning],
        schema: Schema | None,
        contradiction: ContradictionMode | None,
        dry_run: bool,
    ) -> None:
        """Retire a source as replace_source would, with a removed status and its warnings when a version was current.

        @param source_id (str): the source id.
        @param synced (list[SyncedSource]): the sync's statuses, appended to.
        @param warnings (list[InsertWarning]): the sync's warnings, appended to.
        @param schema (Schema | None): the per-call schema, or None for the graph's.
        @param contradiction (ContradictionMode | None): the per-call contradiction mode, or None for the graph's.
        @param dry_run (bool): only report the removed status, with no write.
        @return (None): nothing.
        """
        if dry_run:
            synced.append(SyncedSource(source_id=source_id, status="removed"))
            return
        at = now()
        ns = self._c.namespace
        mode, caps = self._c._contradiction_for(contradiction, schema if schema is not None else self._c._schema)
        settle = caps if mode in ("supersede", "llm") else None
        removed = await self._c._in_tx(
            partial(_ops.remove_source, ns=ns, source_id=source_id, at=at, known=at, caps=settle)
        )
        if removed is None:
            return
        retired, notes = removed
        synced.append(SyncedSource(source_id=source_id, status="removed", source_diff=SourceDiff(retired=retired)))
        notes = [w.model_copy(update={"source_id": source_id}) for w in notes]
        warnings.extend(_retired(source_id, notes, len(retired), "was removed"))

    @counted("insert.extract")
    async def extract(
        self,
        text: str,
        *,
        source_id: str | None = None,
        instructions: ExtractionInstructions | Mapping[str, Any] | None = None,
        prompts: ExtractionPrompts | Mapping[str, Any] | None = None,
        schema: Schema | Mapping[str, Any] | None = None,
        chunking: Chunking = "tokens",
        chunk_size: int | None = None,
        chunk_overlap: int | None = None,
        redact: Redact | None = None,
        **options: Unpack[_NoOptions],
    ) -> Extraction:
        """Extract the facts of a text as insert.text would, with the graph's extraction settings, and write nothing.

        Pass the result with the same text, source_id, chunking, chunk_size, and chunk_overlap to insert.text as facts
        to store it, so the LLM calls can run in parallel while one writer stores the results. A failed chunk is logged
        at WARNING and its facts are missing, and so is a fact whose quote failed the check; a failure of every call
        raises ExtractionError.

        Args:
            text: the text.
            source_id: the source the text will be stored under; without one it is text:<digest of the text>, as in
                insert.text. Extracted evidence cites its chunks.
            instructions: Domain guidance for extraction, defaulting to the graph's guidance.
            prompts: Extraction template overrides, defaulting to the graph's templates.
            schema: The schema for this call, defaulting to the graph's schema.
            chunking: "tokens", or "markdown" to split on headings, as insert.text will store it.
            chunk_size: the maximum tokens per chunk, as insert.text takes it.
            chunk_overlap: the tokens consecutive chunks share, as insert.text takes it.
            redact: masks private blocks and secrets in the text before extraction, as insert.text takes it.

        Returns:
            the extracted entities, relations, preferences, and decisions, with the extraction_fingerprint insert.text
            stores, or None when a chunk failed.
        """
        check_options(
            "insert.extract",
            options,
            ["source_id", "instructions", "prompts", "schema", "chunking", "chunk_size", "chunk_overlap", "redact"],
        )
        rules = self._rules(redact)
        if not isinstance(text, str):
            raise ValidationError(f"text must be a string, got {type_name(text)}")
        if _unstorable(text):
            raise ValidationError("text cannot contain NUL or unpaired surrogate characters")
        _require_optional_text("source_id", source_id)
        require_chunking(chunking)
        sizes = chunk_sizes(chunk_size, chunk_overlap)
        text = normalize_source_text(text)
        if not text.strip():
            raise ValidationError("text cannot be empty or whitespace")
        if rules is not None:
            text = rules.mask(text)[0]
        if source_id is None:
            source_id = f"text:{content_hash(text.encode('utf-8'))}"
        await self._c._ensure_ready()
        extractor = await self._c._build_extractor(
            as_input(ExtractionInstructions, instructions, "instructions"),
            as_input(ExtractionPrompts, prompts, "prompts"),
            schema=as_schema(schema),
            source_id=source_id,
            chunking=chunking,
            sizes=sizes,
        )
        document = ParsedDocument(text=text, media_type="text/plain", metadata={})
        facts = await self._extract(extractor, document)
        drain = getattr(extractor, "pop_warnings", None)
        popped = cast("list[InsertWarning]", drain() if callable(drain) else [])
        failed = any(w.code == "extraction_partial_failure" and w.chunk_id is not None for w in popped)
        fingerprint = None if failed else _fingerprint(extractor, self._tier(extractor), chunking, sizes)
        return _masked(facts, rules)[0].model_copy(update={"extraction_fingerprint": fingerprint})

    @traced_method("selfgraph.insert.facts", insert_attributes)
    async def facts(
        self,
        facts: Extraction | Mapping[str, Any],
        *,
        source_id: str | None = None,
        event_time: date | str | None = None,
        schema: Schema | Mapping[str, Any] | None = None,
        schema_mode: SchemaMode | None = None,
        resolver: EntityResolver | ResolverMode | None = None,
        contradiction: ContradictionMode | None = None,
        placeholders: bool = False,
        redact: Redact | None = None,
        replace_source: bool = False,
        progress: Callable[[int, int], object] | None = None,
        **options: Unpack[_NoOptions],
    ) -> InsertResult:
        """Merge ready facts into the graph as idempotent upserts.

        References are validated before any write. The batch is atomic on transactional
        backends (SQLite, Neo4j, Memgraph); auto-commit backends (HydraDB, Kuzu, LadybugDB,
        FalkorDB) apply writes incrementally, so a mid-batch failure can leave earlier writes in place.
        Re-running the same facts reconciles a partial write rather than duplicating it.

        With placeholders, an entity reference that is neither in the facts nor in the graph is stored as a
        placeholder entity instead of failing the batch, and each one is reported as a "placeholder_created"
        warning. A later insert or entities.create of an entity with that id fills it in.

        With replace_source, the facts are the new content of source_id: every current relation that only earlier
        inserts of the source stated, and that these facts do not state, is retired as insert.text retires it, and the
        result's source_diff lists what was kept, added, and retired.

        Args:
            facts: the facts to merge.
            source_id: optional source id to attach as provenance; evidence without a source_id cites it.
            event_time: the default event time (a datetime or ISO 8601 text) for
                relations, preferences, and decisions that carry none of their own.
            schema: The schema for this call, defaulting to the graph's schema.
            schema_mode: How to handle facts outside the schema, defaulting to the graph's mode.
            resolver: entity resolution for this call, else the graph's.
            contradiction: how to handle a relation that breaks a schema max_count,
                or None for the graph's mode.
            placeholders: store a placeholder for each entity reference the graph does not hold yet.
            redact: how relation evidence quotes are masked before they are stored, as insert.text takes it.
            replace_source: treat the facts as a replacement of what source_id stated before; needs source_id.
            progress: called as progress(done, total) after the entities, relations, preferences, and decisions are
                each written, counting the facts written; on a transactional store a later failure rolls them back.

        Returns:
            the inserted entities, relations, preferences, decisions, and merges, with source_diff when replace_source
            is set.
        """
        check_options(
            "insert.facts",
            options,
            [
                "source_id",
                "event_time",
                "schema",
                "schema_mode",
                "resolver",
                "contradiction",
                "placeholders",
                "redact",
                "replace_source",
                "progress",
            ],
        )
        _require_optional_text("source_id", source_id)
        _require_bool("placeholders", placeholders)
        _require_bool("replace_source", replace_source)
        if replace_source and source_id is None:
            raise ValidationError("replace_source needs a source_id: it replaces that source's earlier versions")
        if progress is not None and not callable(progress):
            raise ValidationError(f"progress must be a function, got {type_name(progress)}", field="progress")
        rules = self._rules(redact)
        if facts is None:
            raise ValidationError("invalid facts: expected object")
        async with self._c._writing(checks=True):
            given, secrets, private = _masked(
                await asyncio.to_thread(as_input, Extraction, _inherit_source(facts, source_id), "facts"), rules
            )
            async with self._c._writing():
                pass
            return await self._c._apply_facts(
                given,
                source_id=source_id,
                parsed_text=None,
                media_type=None,
                metadata=None,
                default_event_time=parse_time(event_time, "event_time"),
                warnings=redacted_warning(secrets, private),
                schema=as_schema(schema),
                schema_mode=schema_mode,
                resolver=resolver,
                contradiction=contradiction,
                placeholders=placeholders,
                replace_source=replace_source,
                restated=replace_source,
                progress=progress,
            )

    upsert_text = text
    upsert_facts = facts


def _other_model(extractor: object, tier: str) -> str | None:
    """Name the spaCy model an insert runs when it is not the default one.

    @param extractor (object): the extractor of the insert.
    @param tier (str): the extraction tier it runs.
    @return (str | None): the model name, or None for the default model and every other tier.
    """
    return getattr(extractor, "model", None) if tier == "spacy" else None


def _fingerprint(extractor: object, tier: str, chunking: Chunking, sizes: tuple[int, int] | None = None) -> str:
    """Digest the extraction settings that decide what a source yields, so a change to them reads as a change.

    @param extractor (object): the extractor of the insert.
    @param tier (str): the extraction tier it runs.
    @param chunking (Chunking): how the text is chunked.
    @param sizes (tuple[int, int] | None): the chunk size and overlap, or None for the defaults, which add nothing.
    @return (str): the digest.
    """
    settings: dict[str, Any] = {"chunking": chunking, "extraction": tier}
    if sizes is not None:
        settings["chunk_size"], settings["chunk_overlap"] = sizes
    if isinstance(extractor, LLMExtractor):
        settings["passes"] = extractor.settings()
    if (model := _other_model(extractor, tier)) is not None:
        settings["spacy_model"] = model
    return content_hash(json.dumps(settings, sort_keys=True).encode("utf-8"))


def _fresh(stored: Mapping[str, Any], fingerprint: str) -> bool:
    """Tell whether a stored source version is complete and was extracted with these extraction settings.

    @param stored (Mapping[str, Any]): the stored version, empty when absent.
    @param fingerprint (str): the digest of this insert's extraction settings.
    @return (bool): True when extracting it again would repeat the stored extraction.
    """
    return not stored.get("incomplete") and stored.get("extraction_fingerprint") == fingerprint


def _unchanged(source_id: str, version: str, diff: SourceDiff | None) -> InsertResult:
    """Report a text insert skipped because its source already holds the text, its inputs, and extraction settings.

    @param source_id (str): the source id.
    @param version (str): the stored version id.
    @param diff (SourceDiff | None): what replace_source keeps, or None without replace_source.
    @return (InsertResult): the result with no new facts and a source_unchanged warning.
    """
    message = (
        f"source {source_id!r} already holds this text as version {version}, extracted with the same settings; "
        "nothing was extracted or written, pass force to extract it again"
    )
    warning = InsertWarning(code="source_unchanged", message=message, source_id=source_id)
    return InsertResult(
        source_id=source_id, source_version=version, created_at=now(), warnings=[warning], source_diff=diff
    )


def _settings_changed(
    stored: list[str], extractor: object, tier: str, chunking: Chunking, sizes: tuple[int, int] | None = None
) -> InsertWarning:
    """Warn that sources with unchanged text were extracted again only because the extraction settings changed.

    @param stored (list[str]): the fingerprint each such source was last extracted with.
    @param extractor (object): the extractor of this sync.
    @param tier (str): the extraction tier it runs.
    @param chunking (Chunking): how this sync chunks the text.
    @param sizes (tuple[int, int] | None): the chunk size and overlap this sync uses, or None for the defaults.
    @return (InsertWarning): the extraction_settings_changed warning.
    """
    named = {t: _fingerprint(None, t, chunking, sizes) for t in ("custom", "off", "regex", "spacy")}
    known = sorted(t for t, digest in named.items() if digest in stored)
    other = ["other chunking, spaCy model, or LLM settings"] if set(stored) - set(named.values()) else []
    was = [f"tier {t!r}" for t in known] + other
    model = _other_model(extractor, tier)
    runs = f"tier {tier!r}" if model is None else f"tier {tier!r} with model {model!r}"
    message = (
        f"extracted {len(stored)} source(s) with unchanged text again because they were last extracted with "
        f"{' or '.join(was)} and this sync runs {runs}; hosts that sync one graph with different extraction "
        "settings extract it all again on every sync"
    )
    return InsertWarning(code="extraction_settings_changed", message=message)


def _elsewhere(path: str | None, stored: Iterable[str | None]) -> str | None:
    """Find another directory, still on disk, that an earlier sync of the folder read a source from.

    @param path (str | None): the directory this sync reads, or None to look for none.
    @param stored (Iterable[str | None]): the directories stored on the sources remove_missing would retire.
    @return (str | None): the first such directory in sorted order, or None.
    """
    if path is None:
        return None
    return next((p for p in sorted({p for p in stored if p is not None and p != path}) if os.path.isdir(p)), None)


def _masked(facts: Extraction, rules: Redactor | None) -> tuple[Extraction, int, int]:
    """Mask the evidence quotes of a set of facts when redaction is on.

    @param facts (Extraction): the facts.
    @param rules (Redactor | None): the redactor, or None when redaction is off.
    @return (tuple[Extraction, int, int]): the facts, the secrets masked, and the private blocks masked.
    """
    return (facts, 0, 0) if rules is None else rules.mask_quotes(facts)


def _per_source(name: str, values: Mapping[str, Any] | None, sources: Mapping[str, Any]) -> Iterable[tuple[str, Any]]:
    """Check a per-source sync option is a mapping keyed by ids that sources names, and return its items.

    @param name (str): the option name, for the error.
    @param values (Mapping[str, Any] | None): the option, or None for none.
    @param sources (Mapping[str, Any]): the sync's sources.
    @return (Iterable[tuple[str, Any]]): the source ids with their values.
    """
    if values is None:
        return ()
    if not isinstance(values, Mapping):
        raise ValidationError(f"{name} must be a mapping of source id to value, got {type_name(values)}", field=name)
    unknown = sorted(str(k) for k in values if k not in sources)
    if unknown:
        raise ValidationError(f"{name} names sources that sources does not: {', '.join(unknown)}", field=name)
    return values.items()


def _inherit_source(facts: object, source_id: str | None) -> object:
    """Give relation evidence that names no source the call's source_id.

    @param facts (object): the facts as given.
    @param source_id (str | None): the call's source id.
    @return (object): the facts, with each evidence item lacking a source_id citing the call's source.
    """
    if source_id is None or not isinstance(facts, Mapping) or not isinstance(facts.get("relations"), list | tuple):
        return facts
    relations = [
        {
            **rel,
            "evidence": [
                {**ev, "source_id": source_id} if isinstance(ev, Mapping) and "source_id" not in ev else ev
                for ev in rel["evidence"]
            ],
        }
        if isinstance(rel, Mapping) and isinstance(rel.get("evidence"), list | tuple)
        else rel
        for rel in facts["relations"]
    ]
    return {**facts, "relations": relations}
