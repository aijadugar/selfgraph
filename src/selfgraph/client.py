from __future__ import annotations

import asyncio
import logging
import random
import warnings
import weakref
from collections.abc import AsyncIterator, Awaitable, Callable, Collection, Mapping, Sequence
from concurrent.futures import Future
from contextlib import AsyncExitStack, asynccontextmanager, nullcontext
from datetime import date, datetime, timezone
from functools import cache, partial
from typing import Any, Literal, TypedDict, TypeVar, overload

from typing_extensions import Unpack

from . import _ops, ids, resolution, retrieval, tiers
from ._context import ContextFormat, ContextRenderer, validate_context_format
from ._cypher_guard import (
    CYPHER_MAX_ROWS,
    CYPHER_TIMEOUT,
    check_cypher_limits,
    check_run_limits,
    cypher_rows_error,
    cypher_writes,
)
from ._diff import about_entity, decode_diff_cursor, graph_diff, page
from ._embedding_cache import EmbeddingCache
from ._execution import _CLOSING, _WRITE_WARNINGS, _WRITING, _store_call
from ._export import facts_document, obsidian_vault
from ._maintenance import index_lint, inspect, namespace_lint, scan_entities, scan_relations
from ._plan import resolve_plan
from ._redact import Redact, redactor
from ._serde import L_ENTITY, L_EVIDENCE, L_SOURCE_VERSION, L_TRACE, aware, decode_evidence, json_iso, now
from ._snapshot import (
    check_snapshot,
    drop_rows,
    export_rows,
    holds_rows,
    migration_receipt,
    restore_rows,
    snapshot_schema,
)
from ._telemetry import UsageReporter, counted, telemetry_enabled
from ._telemetry import telemetry_url as check_telemetry_url
from ._tracing import neighbors_attributes, path_attributes, retrieve_attributes, search_attributes, span, traced_method
from ._unicode import warm
from .citations import CitationEvidence, check_citations
from .code import Code
from .code._git import commit_known_at
from .contradiction import judge_contradictions
from .errors import (
    CLOSED_MESSAGE,
    CLOSED_READ_MESSAGE,
    CLOSED_WRITE_MESSAGE,
    EMBEDDER_HINT,
    RERANK_EMBEDDER_HINT,
    StoreError,
    TransientError,
    ValidationError,
    needs_llm,
)
from .extraction.chunking import Chunking
from .extraction.extractor import _FALLBACK_TYPE, LLMExtractor
from .extraction.prompts import check_prompts
from .ids import (
    _require_namespace,
    _require_unit,
    canonical_entity_id,
    decision_id,
    entity_id,
    namespace_problem,
    source_node_id,
    type_name,
)
from .insert import Insert
from .llm.base import EmbedderArg, LLMArg, build_embedder, resolve_llm
from .llm.tasks import PASSES, LLMTasks, check_llm_tasks, resolved_passes, task_client, task_llm, task_tier
from .models import (
    AnswerabilityReport,
    CitationReport,
    CypherResult,
    DecisionTrace,
    DecisionTraceInput,
    DropNamespaceResult,
    ExportFacts,
    Extraction,
    ExtractionInstructions,
    ExtractionPrompts,
    GraphDiff,
    HeldFact,
    InsertResult,
    InsertWarning,
    JsonValue,
    LintIssue,
    NamespaceInfo,
    NeighborsResult,
    PathResult,
    QueryPlan,
    QueryResult,
    Readiness,
    Relation,
    RetrievalResult,
    SearchResult,
    SnapshotImport,
    SnapshotRow,
    SourceDiff,
    _NoOptions,
    as_input,
    check_options,
    tool_signatures,
)
from .protocols import STORE_METHODS, Extractor, GraphPrimitives, GraphStore, Provider, Reranker
from .provenance import insert_version, link_version, record_source, version_fields
from .resolution import (
    EntityResolver,
    Resolution,
    ResolverMode,
    as_resolver,
    candidate_marks,
    fold_bridges,
    merge_bridges,
    merge_warnings,
    note_decision_evidence,
    plan_resolution,
    require_resolver,
    revise_restated,
    save_merges,
    trim_resolution,
)
from .resources import Decisions, Entities, Maintenance, Preferences, Relations, Sources
from .resources._common import page_limit
from .retrieval import KINDS, MAX_TERM_CHARS, MAX_TERMS, first_number, followed, require_hops
from .retrieval import check_answerable as _check_answerable
from .retrieval import find_path as _find_path
from .retrieval import neighbors as _neighbors
from .retrieval import retrieve as _retrieve
from .retrieval import search as _search
from .schema import (
    ContradictionMode,
    Schema,
    SchemaMode,
    SchemaSuggestion,
    as_schema,
    canonicalize_stored_types,
    contradiction_caps,
    drop_off_schema,
    enforce_schema,
    log_schema_warnings,
    outdated_schema,
    relation_type_forms,
    require_contradiction_mode,
    require_schema_for_mode,
    require_schema_mode,
    require_schema_not_older,
    schema_changes,
    suggest_from_graph,
)

_T = TypeVar("_T")

__all__ = ["SelfGraph"]

_MAX_TX_RETRIES = 12
_TX_RETRY_BASE_DELAY = 0.02
_TX_RETRY_MAX_DELAY = 1.0
_CLOSE_WAIT = 30.0
_LEXICAL_NOTE = "the check is lexical; embedding seeds may still find what the missing terms ask about"

_log = logging.getLogger(__name__)
_UNISOLATED_WARNED: weakref.WeakValueDictionary[int, Any] = weakref.WeakValueDictionary()
_STORE_HOLDS: dict[int, int] = {}


def _hold_store(store: GraphStore) -> None:
    """Count one more open graph on a store, forgetting the count once the store is garbage collected."""
    key = id(store)
    if key not in _STORE_HOLDS:
        try:
            weakref.finalize(store, _STORE_HOLDS.pop, key, None)
        except TypeError:
            return
    _STORE_HOLDS[key] = _STORE_HOLDS.get(key, 0) + 1


async def release_store(store: GraphStore, every: bool = False) -> None:
    """Drop one graph's hold on a store, or every hold when its owner shuts down, and close it once none is left."""
    held = _STORE_HOLDS.pop(id(store), 0)
    if held > 1 and not every:
        _STORE_HOLDS[id(store)] = held - 1
        return
    close = getattr(store, "close", None)
    if close is not None and (held > 0 or not every):
        await close()


async def _wrote_raw(_tx: GraphPrimitives) -> None:
    """Write nothing: the transaction around a raw Cypher write stores only the namespace's new write token.

    @param _tx (GraphPrimitives): the transaction.
    @return (None): nothing.
    """


@cache
def _warm_write_patterns() -> None:
    """Compile the name patterns a write uses before its transaction, so a first write does not hold a lock for it."""
    warm(_ops, ids, resolution, retrieval)


def _warn_unisolated(store: GraphStore) -> None:
    """Warn once per store object whose writes other processes or store objects on its graph can interleave.

    @param store (GraphStore): the graph store.
    @return (None): nothing.
    """
    if getattr(store, "isolates_processes", True) is not False or _UNISOLATED_WARNED.get(id(store)) is store:
        return
    _UNISOLATED_WARNED[id(store)] = store
    _log.warning(
        "%s isolates writes only within one store object in one process; writers in other processes or "
        "on other store objects for the same graph can exceed max_count and lose merges, so route writes "
        "through one store object (docs/backends.md#concurrency)",
        type(store).__name__,
    )


def _require_filters(**filters: object) -> None:
    """Validate each filter list given to search or retrieve: a list of strings that names at least one.

    @param filters (object): each filter by its option name, None when not given.
    @return (None): nothing; raises ValidationError for the first bad one.
    """
    for name, given in filters.items():
        if given is not None:
            _ops._require_list(name, given)
            if not given:
                raise ValidationError(f"{name} must name at least one {name[:-1].replace('_', ' ')}", field=name)


def _restated(
    dec: DecisionTraceInput, stored: DecisionTrace | None, default_event_time: datetime | None, revived: bool
) -> DecisionTraceInput:
    """Merge an inserted decision over the stored one, so a restatement keeps every field it leaves out.

    @param dec (DecisionTraceInput): the decision as inserted.
    @param stored (DecisionTrace | None): the stored trace with the same id, or None when it is new.
    @param default_event_time (datetime | None): the insert's event_time, for a decision that names none.
    @param revived (bool): the stored trace was reversed only because its sources stopped stating it.
    @return (DecisionTraceInput): the decision to write; a new or revived one without a status is completed.
    """
    dec = dec.model_copy(update={"event_time": dec.event_time or default_event_time})
    if stored is None:
        return dec if dec.status is not None else dec.model_copy(update={"status": "completed"})
    kept = {
        "steps": [s.relation_id for s in stored.steps],
        "actor_entity": stored.actor_entity,
        "summary": stored.summary,
        "rationale": stored.rationale,
        "outcome_entity": stored.outcome_entity,
        "alternative_entities": stored.alternative_entities,
        "status": "completed" if revived else stored.status,
        "event_time": stored.event_time,
    }
    return dec.model_copy(update={k: v for k, v in kept.items() if getattr(dec, k) in (None, [])})


def _decision_key(tid: str, dec: DecisionTraceInput) -> tuple[Any, ...]:
    """The key that finds a resolved decision among the ones a merge rewrote.

    @param tid (str): its id.
    @param dec (DecisionTraceInput): the decision, with resolved ids.
    @return (tuple[Any, ...]): its id, outcome, and alternatives.
    """
    return tid, dec.outcome_entity, *dec.alternative_entities


def _before_merges(resolution: Resolution | None) -> dict[tuple[Any, ...], DecisionTraceInput]:
    """Read the decisions the merges of this insert rewrote as they were given.

    @param resolution (Resolution | None): the planned resolution, or None without a resolver.
    @return (dict[tuple[Any, ...], DecisionTraceInput]): each decision before the merges, by _decision_key after them.
    """
    rewrites = [rw for rec in (resolution.merges if resolution else ()) for rw in rec.rewrites if rw.kind == "decision"]
    return {
        _decision_key(rw.id, DecisionTraceInput.model_validate(rw.rewritten)): DecisionTraceInput.model_validate(
            rw.original
        )
        for rw in rewrites
    }


def _tid_of(dec: Mapping[str, Any]) -> str:
    """The id a decision is stored under.

    @param dec (Mapping[str, Any]): the decision, with resolved ids.
    @return (str): its own id, or the one its actor and title give.
    """
    return dec.get("id") or decision_id(dec.get("actor_entity"), dec["title"])


def _merged_refs(resolution: Resolution | None, refused: Collection[str]) -> dict[str, dict[str, list[str]]]:
    """The merges that gave the preferences and decisions of an insert the entity ids they name. A rewrite of a
    decision that took nothing from the insert is dropped when the decision had the same id before the merge, so an
    unmerge does not write what the insert did not.

    @param resolution (Resolution | None): the planned resolution, or None without a resolver.
    @param refused (Collection[str]): the ids of the decisions that kept every stored value.
    @return (dict[str, dict[str, list[str]]]): by preference or decision id, the merge ids behind each field.
    """
    through: dict[str, dict[str, list[str]]] = {}
    for rec in resolution.merges if resolution else ():
        rec.rewrites = [rw for rw in rec.rewrites if rw.id not in refused or _tid_of(rw.original) != rw.id]
        for rw in rec.rewrites:
            if rw.id in refused:
                continue
            for key in _ops._REF_FIELDS:
                was, now = rw.original.get(key), rw.rewritten.get(key)
                if was != now:
                    through.setdefault(rw.id, {})[key] = [ids.entity_merge_id(str(now), str(was))]
    return through


def _folded(dec: DecisionTraceInput, original: DecisionTraceInput) -> bool:
    """Report whether a decision's outcome is an alternative only because a merge of this insert joined the two.

    @param dec (DecisionTraceInput): the decision to write, already merged over the stored one.
    @param original (DecisionTraceInput): the decision as given, before the merges; what it leaves out is unchanged.
    @return (bool): True when no alternative that is the outcome now was the outcome before.
    """
    outcome = original.outcome_entity or dec.outcome_entity
    before = original.alternative_entities or dec.alternative_entities
    return all(
        old != outcome for old, new in zip(before, dec.alternative_entities, strict=True) if new == dec.outcome_entity
    )


def _drop_chosen(
    dec: DecisionTraceInput, tid: str, stored: DecisionTrace | None, original: DecisionTraceInput | None
) -> tuple[DecisionTraceInput, list[InsertWarning]]:
    """Take a decision's outcome out of the alternatives it passed over, with an outcome_in_alternatives warning.

    @param dec (DecisionTraceInput): the decision to write.
    @param tid (str): its id, which the warning names.
    @param stored (DecisionTrace | None): the stored trace with the same id, or None when it is new.
    @param original (DecisionTraceInput | None): the decision before the merges of this insert, or None when none
        rewrote it.
    @return (tuple[DecisionTraceInput, list[InsertWarning]]): the decision, whose alternatives leave out its outcome
        unless a merge folded one into it, which an unmerge puts back; and the warning, if any.
    """
    outcome = dec.outcome_entity
    kept = stored and (stored.outcome_entity, stored.alternative_entities) == (outcome, dec.alternative_entities)
    if kept or outcome is None or outcome not in dec.alternative_entities:
        return dec, []
    if original is not None and _folded(dec, original):
        return dec, []
    message = f"decision {tid} listed its outcome {outcome} as an alternative, so that alternative was dropped"
    left = [a for a in dec.alternative_entities if a != outcome]
    return (
        dec.model_copy(update={"alternative_entities": left}),
        [InsertWarning(code="outcome_in_alternatives", message=message)],
    )


async def _over_stored(
    tx: GraphPrimitives,
    ns: str,
    tid: str,
    dec: DecisionTraceInput,
    source_id: str | None,
    default_event_time: datetime | None,
    created_at: datetime,
    original: DecisionTraceInput | None,
    exported_at: datetime | None,
    adds_only: bool,
    before: dict[str, tuple[DecisionTrace | None, bool]],
    refused: set[str],
) -> tuple[DecisionTraceInput, list[InsertWarning]]:
    """Merge an inserted decision over the stored one, keeping the stored values the insert may not replace: those of
    one written by hand that a source states, and those keep_decision keeps.

    @param tx (GraphPrimitives): the transaction.
    @param ns (str): the namespace.
    @param tid (str): the decision id.
    @param dec (DecisionTraceInput): the decision as inserted.
    @param source_id (str | None): the insert's source, or None.
    @param default_event_time (datetime | None): the insert's event_time, for a decision that names none.
    @param created_at (datetime): the insert's timestamp, which a decision this insert created carries.
    @param original (DecisionTraceInput | None): the decision before the merges of this insert, or None when none
        rewrote it.
    @param exported_at (datetime | None): when the facts were exported, or None.
    @param adds_only (bool): the graph's inserts may not change a stored decision.
    @param before (dict[str, tuple[DecisionTrace | None, bool]]): each decision of this insert as stored before it, and
        whether only its sources reversed it; added to, so a repeated id is judged by what was stored.
    @param refused (set[str]): receives the id of a decision written by hand, which keeps every value.
    @return (tuple[DecisionTraceInput, list[InsertWarning]]): the decision to write, and its warnings.
    """
    stored = await _ops.get_trace(tx, ns, tid)
    if source_id is not None and stored is not None and stored.created_at != created_at:
        kept = await _ops.keep_hand_written(tx, ns, source_id, dec, stored)
        if kept is not None:
            refused.add(tid)
            return kept
    revived = stored is not None and await _ops.reversed_by_source(tx, ns, stored)
    held, was_revived = before.setdefault(tid, (stored, revived))
    dec = _restated(dec, stored, default_event_time, revived)
    kept, notes = _ops.keep_decision(dec, held, was_revived, exported_at, adds_only)
    same = (kept.outcome_entity, kept.alternative_entities) == (dec.outcome_entity, dec.alternative_entities)
    kept, dropped = _drop_chosen(kept, tid, stored, original if same else None)
    return kept, [*notes, *dropped]


class _ConnectionOptions(TypedDict, total=False):
    store: str | None
    uri: str | None
    auth: str | tuple[str, str] | None
    auth_env: str | None
    database: str | None
    tenant: str | None
    sub_tenant: str | None
    namespace: str
    namespace_from: Literal["branch", "worktree", "off"] | None
    llm_provider: str | None
    llm_model: str | None
    llm_tasks: LLMTasks | str | None
    llm_api_key: str | None
    llm_api_key_env: str | None
    llm_base_url: str | None
    llm_timeout: float | str | None
    llm_concurrency: int | str | None
    llm_max_tokens: int | str | None
    llm_max_retries: int | str | None
    llm_requests_per_minute: int | str | None
    schema: str | Schema | Mapping[str, Any] | None
    instructions: str | ExtractionInstructions | Mapping[str, Any] | None
    prompts: str | ExtractionPrompts | Mapping[str, Any] | None
    schema_mode: SchemaMode | None
    resolver: ResolverMode | None
    contradiction: ContradictionMode | None
    extraction: tiers.ExtractionTier | None
    level: tiers.Level | None
    max_tier: tiers.Level | None
    read_only: bool | str | None
    pin_namespace: bool | str | None
    allow_remote_code: bool | str | None
    tools: str | None
    start_local: bool | str | None
    redact: bool | str | Sequence[str] | None
    sqlite_busy_timeout: float | str | None
    kuzu_busy_timeout: float | str | None
    telemetry: bool | str | None
    telemetry_url: str | None


class _GraphOptions(TypedDict, total=False):
    llm: LLMArg | None
    llm_tasks: LLMTasks | None
    instructions: ExtractionInstructions | Mapping[str, Any] | None
    prompts: ExtractionPrompts | Mapping[str, Any] | None
    extractor: Extractor | None
    namespace: str
    schema: Schema | Mapping[str, Any] | None
    schema_mode: SchemaMode
    resolver: EntityResolver | ResolverMode | None
    contradiction: ContradictionMode | None
    level: tiers.Level
    max_tier: tiers.Level
    extraction: tiers.ExtractionTier | None
    seeds: tiers.SeedTier | None
    embedder: EmbedderArg | None
    rerank: tiers.RerankTier | None
    reranker: Reranker | None
    provider: Provider | None
    cypher_timeout: float
    cypher_max_rows: int
    redact: Redact
    telemetry: bool | None
    telemetry_url: str | None


class _RetrieveOptions(TypedDict, total=False):
    strategy: Literal["bfs", "dfs", "ppr"] | None
    depth: int
    k: int
    max_nodes: int
    budget_tokens: int
    as_of: date | str | None
    known_at: date | str | None
    valid_from: date | str | None
    valid_to: date | str | None
    valid_mode: Literal["overlaps", "starts"]
    at_commit: str | None
    seeds: tiers.SeedTier | None
    skip_hubs: bool
    numbered: bool | int
    number_passages_only: bool
    rerank: tiers.RerankTier | None
    diversity: float
    context_format: ContextFormat | ContextRenderer
    explain: bool
    max_passages: int
    types: list[str] | None
    relation_types: list[str] | None
    source_ids: list[str] | None


def _report(progress: Callable[[int, int], object] | None, kinds: tuple[Sequence[object], ...], kind: int) -> None:
    """Tell an insert's progress callback how many facts are written after one kind of them is.

    @param progress (Callable[[int, int], object] | None): the callback, or None for none.
    @param kinds (tuple[Sequence[object], ...]): the entities, relations, preferences, and decisions being written.
    @param kind (int): the index of the kind just written.
    @return (None): nothing.
    """
    if progress is not None:
        progress(sum(map(len, kinds[: kind + 1])), sum(map(len, kinds)))


async def _recount_stopped(
    tx: GraphPrimitives, ns: str, replaced: str | None, prior: set[str], stopped: bool | None
) -> bool | None:
    """Count the sources of a replaced source's facts again when an earlier write of it stopped part way.

    @param tx (GraphPrimitives): the active transaction.
    @param ns (str): the namespace.
    @param replaced (str | None): the source being replaced, or None for none.
    @param prior (set[str]): the ids its versions support.
    @param stopped (bool | None): whether a write stopped, or None to read it from the stored versions.
    @return (bool | None): whether one did, or None when nothing is replaced and the caller did not say.
    """
    if stopped is None and replaced:
        stopped = bool(await _ops.stopped_sources(tx, ns, [replaced]))
    if stopped:
        await _ops.recount_sources(tx, ns, sorted(prior))
    return stopped


async def _resaved_targets(
    tx: GraphPrimitives,
    ns: str,
    source_id: str | None,
    parsed_text: str | None,
    sizes: tuple[int, int] | None,
    facts: Extraction,
    resolved: Extraction,
) -> set[str]:
    """List the facts that come back when a text added to a source was replaced and is saved again.

    @param tx (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str | None): the source the text is added to, or None when it replaces one or has none.
    @param parsed_text (str | None): the source text, or None for insert.facts.
    @param sizes (tuple[int, int] | None): the chunk size and overlap, or None for the defaults.
    @param facts (Extraction): the facts as given.
    @param resolved (Extraction): the facts to write.
    @return (set[str]): the ids that come back.
    """
    if source_id is None:
        return set()
    version = await insert_version(tx, ns, source_id, parsed_text, sizes, facts, False)
    return await _ops.resaved_targets(tx, ns, source_id, version, resolved)


@tool_signatures
class SelfGraph:
    """Build and query a knowledge graph in one namespace.

    Supply a store to choose where the graph lives. Write structured facts or
    extract facts from text with `insert`. Use `entities` and `relations` for
    direct lookups, or `retrieve` for context assembled around a question.
    Use the graph as an async context manager to initialize and close its store.
    """

    def __init__(
        self,
        store: GraphStore | None = None,
        *,
        llm: LLMArg | None = None,
        llm_tasks: LLMTasks | None = None,
        instructions: ExtractionInstructions | Mapping[str, Any] | None = None,
        prompts: ExtractionPrompts | Mapping[str, Any] | None = None,
        extractor: Extractor | None = None,
        namespace: str = "default",
        schema: Schema | Mapping[str, Any] | None = None,
        schema_mode: SchemaMode = "warn",
        resolver: EntityResolver | ResolverMode | None = None,
        contradiction: ContradictionMode | None = None,
        level: tiers.Level = "balanced",
        max_tier: tiers.Level = "max",
        extraction: tiers.ExtractionTier | None = None,
        seeds: tiers.SeedTier | None = None,
        embedder: EmbedderArg | None = None,
        rerank: tiers.RerankTier | None = None,
        reranker: Reranker | None = None,
        provider: Provider | None = None,
        cypher_timeout: float = CYPHER_TIMEOUT,
        cypher_max_rows: int = CYPHER_MAX_ROWS,
        redact: Redact = True,
        telemetry: bool | None = None,
        telemetry_url: str | None = None,
        **options: Unpack[_NoOptions],
    ) -> None:
        """Configure the graph and its defaults for inserts and queries.

        Args:
            store: Backend that holds the graph.
            llm: Configuration or client for model-based capabilities.
            llm_tasks: Per-task model settings, one entry per task with enabled, model, and max_tokens; a task
                without an entry uses llm.
            instructions: Domain guidance for text extraction.
            prompts: Templates that override the default extraction prompts.
            extractor: Custom text extractor.
            namespace: Logical partition within the store.
            schema: Entity and relation types used for extraction and validation.
            schema_mode: How inserts handle facts outside the schema.
            resolver: Default strategy for matching duplicate entities.
            contradiction: Default policy for conflicting relations.
            level: Preset for capability tiers.
            max_tier: Highest preset tier allowed for each capability.
            extraction: Override the preset text extraction tier.
            seeds: Override the preset retrieval seeding tier.
            embedder: Custom embedder for embedding-enabled tiers.
            rerank: Override the preset reranking tier.
            reranker: Custom context reranker.
            provider: One object with generate, embed, and rerank that supplies llm, embedder, and reranking
                when those are not given.
            cypher_timeout: Default seconds a run_cypher query may run, 30 unless set.
            cypher_max_rows: Default most rows a run_cypher query may return, 10000 unless set.
            redact: Mask private blocks and secrets in inserted text and evidence quotes before they are stored or
                sent to the LLM: True for the shared patterns, False for none, or extra regular expressions.
            telemetry: Send anonymous usage counts; on unless False, SELFGRAPH_TELEMETRY=false or DO_NOT_TRACK=1.
            telemetry_url: Receiver URL for the usage counts; see docs/telemetry.md for the payload.
        """
        check_options(
            "SelfGraph",
            options,
            [
                "llm",
                "llm_tasks",
                "instructions",
                "prompts",
                "extractor",
                "namespace",
                "schema",
                "schema_mode",
                "resolver",
                "contradiction",
                "level",
                "max_tier",
                "extraction",
                "seeds",
                "embedder",
                "rerank",
                "reranker",
                "provider",
                "cypher_timeout",
                "cypher_max_rows",
                "redact",
                "telemetry",
                "telemetry_url",
            ],
        )
        _require_namespace(namespace)
        require_schema_mode(schema_mode)
        tiers.require_level("level", level)
        tiers.require_level("max_tier", max_tier)
        check_run_limits(cypher_timeout, cypher_max_rows, "cypher_")
        self._cypher_limits = (cypher_timeout, int(cypher_max_rows))
        if store is None:
            raise ValidationError(
                "SelfGraph needs a store; use SelfGraph.from_env() to open the project's local graph", field="store"
            )
        missing = next((name for name in STORE_METHODS if not callable(getattr(store, name, None))), None)
        if missing is not None:
            raise ValidationError(f"store must have a {missing} method, got {type_name(store)}", field="store")
        self._redact = redactor(redact)
        destination = check_telemetry_url(telemetry_enabled(telemetry), telemetry_url)
        self._telemetry = UsageReporter(destination) if destination is not None else None
        self.store = store
        self._namespace = namespace
        if provider is not None:
            if not all(callable(getattr(provider, method, None)) for method in ("generate", "embed", "rerank")):
                raise ValidationError("provider must have generate, embed, and rerank methods", field="provider")
            if llm is None:
                llm = provider
            if embedder is None:
                embedder = provider
        tasks = check_llm_tasks(llm_tasks)
        self._llm_tasks = tasks
        default_llm = resolve_llm(llm)
        if level == "max" and max_tier == "max" and default_llm is None and not tasks:
            raise needs_llm("level 'max'")
        if reranker is not None and not callable(getattr(reranker, "score", None)):
            raise ValidationError(f"reranker must have a score method, got {type_name(reranker)}")
        self._level: tiers.Level = level
        self._max_tier: tiers.Level = max_tier
        self._score_context = (
            reranker.score if reranker is not None else provider.rerank if provider is not None else None
        )
        self._embeddings = EmbeddingCache()
        self._seed_index: dict[str, tuple[str | None, list | None]] = {}
        self._answer_index: dict[str, tuple[str | None, tuple]] = {}
        self._relation_types: dict[str, tuple[str | None, set[str]]] = {}
        self._schedule: dict[str, tuple[tuple[str, str], dict | None]] = {}
        preset = tiers.PRESETS[level]
        if extraction is not None:
            tiers.require_tier("extraction", extraction)
        elif extractor is None:
            opted_in = default_llm is not None or any(tasks.get(name, {}).get("enabled") is True for name in PASSES)
            extraction = "llm" if opted_in else preset["extraction"]
        self._extraction = None if extraction is None else tiers.clamp("extraction", extraction, max_tier)
        self._extraction_logged: set[str] = set()
        self._llm = default_llm
        self._llm_arg = llm
        extracts = self._extraction == "llm" and extractor is None
        self._passes: LLMTasks = resolved_passes(tasks, default_llm, llm) if extracts else {}
        if self._extraction == "llm" and extractor is not None and default_llm is None and not tasks:
            raise needs_llm("extraction 'llm'")

        shared_embedder = build_embedder(embedder) if embedder is not None and max_tier == "max" else None
        self._embedder = self._task_model("seeds", build_embedder, shared_embedder)
        self._rerank_embedder = self._task_model("rerank", build_embedder, shared_embedder)
        self._judge_llm = task_client(
            tasks,
            "contradiction",
            self._task_model("contradiction", lambda model: task_llm(model, llm), default_llm),
            default_llm,
        )
        self._resolver_llm = task_client(
            tasks,
            "resolution",
            self._task_model("resolution", lambda model: task_llm(model, llm), default_llm),
            default_llm,
        )
        if seeds is None:
            seeds = self._task_default("seeds", preset["seeds"])
            if seeds == "embeddings" and self._embedder is None and tasks.get("seeds", {}).get("enabled") is not True:
                seeds = "synonyms"
        self._seeds = self._seed_tier(seeds)
        self._strategy = preset["traversal"]
        rerank_default = self._task_default("rerank", preset["rerank"])
        scores_by_default = (
            provider is not None and self._rerank_embedder is not None and rerank_default == "embeddings"
        )
        if rerank is None and (reranker is not None or scores_by_default):
            self._rerank = "custom"
        else:
            if rerank is None:
                rerank = rerank_default
                if (
                    rerank == "embeddings"
                    and self._rerank_embedder is None
                    and tasks.get("rerank", {}).get("enabled") is not True
                ):
                    rerank = "lexical"
            self._rerank = self._rerank_tier(rerank)
        if resolver is None:
            resolver = self._task_default("resolution", preset["resolution"])
        self._resolver_tier, self._resolver = self._resolver_for(resolver)
        if contradiction is None:
            contradiction = self._task_default("contradiction", preset["contradiction"])
        self._contradiction = self._contradiction_tier(contradiction)
        self._instructions = as_input(ExtractionInstructions, instructions, "instructions")
        self._prompts = as_input(ExtractionPrompts, prompts, "prompts")
        check_prompts(self._prompts)
        self._extractor = extractor
        self._schema = as_schema(schema)
        self._schema_unsaved = self._schema is not None
        self._schema_mode: SchemaMode = schema_mode
        self._adds_only = False
        self._ready = False
        self._closed = False
        self._closing: Future[None] | None = None
        self._closing_task: asyncio.Task[None] | None = None
        self._writes: set[Future[None]] = set()
        self._abandoned = False

        self.entities = Entities(self)
        self.relations = Relations(self)
        self.preferences = Preferences(self)
        self.decisions = Decisions(self)
        self.sources = Sources(self)
        self.maintenance = Maintenance(self)
        self.insert = Insert(self)
        self.content = self.insert
        self.code = Code(self)
        _hold_store(store)

    def _task_model(self, name, resolve, fallback):
        """Resolve the configured model for an available task.

        @param name (str): the task name.
        @param resolve (Callable): the model adapter.
        @param fallback (object): the graph-wide model.
        @return (object | None): the task model.
        """
        task = self._llm_tasks.get(name, {})
        if self._max_tier != "max" or task.get("enabled") is False:
            return None
        model = task.get("model")
        return fallback if model is None else resolve(model)

    def _task_default(self, name: str, default: str) -> str:
        return tiers.LADDERS[name][-1] if self._llm_tasks.get(name, {}).get("enabled") is True else default

    def _task_tier(self, name: str, requested: str) -> str:
        return task_tier(name, requested, self._llm_tasks.get(name, {}).get("enabled"), self._max_tier)

    @property
    def namespace(self) -> str:
        """The namespace this graph reads and writes, read-only; open another graph for another one.

        @return (str): the namespace.
        """
        return self._namespace

    @property
    def schema(self) -> Schema | None:
        """The graph-level schema, read-only.

        @return (Schema | None): the schema, or None when none is set.
        """
        return self._schema

    @property
    def tiers(self) -> dict[str, str]:
        """The level and the tier each capability runs at by default, after the max_tier cap.

        @return (dict[str, str]): the level, the cap, and each capability's default tier.
        """
        extraction = "custom" if self._extractor is not None else self._extraction or "custom"
        if extraction == "spacy":
            from .extraction.basic import _nlp

            extraction = "regex" if _nlp() is None else "spacy"
        return {
            "level": self._level,
            "max_tier": self._max_tier,
            "extraction": extraction,
            "resolution": self._resolver_tier,
            "contradiction": self._contradiction,
            "seeds": "bm25" if self._seeds == "synonyms" and self._schema is None else self._seeds,
            "traversal": self._strategy,
            "rerank": self._rerank,
        }

    def _seed_tier(self, seeds: object) -> str:
        """Validate a seeding tier and lower it to the cost cap.

        @param seeds (object): "bm25", "synonyms", or "embeddings".
        @return (str): the tier to seed with; raises ValidationError for embeddings without an embedder.
        """
        tiers.require_tier("seeds", seeds)
        tier = self._task_tier("seeds", str(seeds))
        if tier == "embeddings" and self._embedder is None:
            raise ValidationError(f"seeds 'embeddings' needs an embedder: {EMBEDDER_HINT}", code="embedder_required")
        return tier

    def _rerank_tier(self, rerank: object) -> str:
        """Validate a reranking tier and lower it to the cost cap.

        @param rerank (object): "off", "lexical", or "embeddings".
        @return (str): the tier to rerank with; raises ValidationError for embeddings without an embedder.
        """
        tiers.require_tier("rerank", rerank)
        tier = self._task_tier("rerank", str(rerank))
        if tier == "embeddings" and self._rerank_embedder is None:
            raise ValidationError(
                f"rerank 'embeddings' needs an embedder: {RERANK_EMBEDDER_HINT}", code="embedder_required"
            )
        return tier

    def _resolver_for(self, resolver: EntityResolver | ResolverMode) -> tuple[str, EntityResolver | None]:
        """Build a resolver from a mode or an object, lowering a mode to the cost cap.

        @param resolver (EntityResolver | ResolverMode): the mode name or a resolver object.
        @return (tuple[str, EntityResolver | None]): the tier name, "custom" for an object, and the resolver.
        """
        if isinstance(resolver, str):
            require_resolver(resolver)
            tier = self._task_tier("resolution", resolver)
            return tier, as_resolver(tier, self._resolver_llm)
        return "custom", as_resolver(resolver, self._resolver_llm)

    def _extraction_passes(self, extraction: object) -> tuple[str, LLMTasks]:
        """Validate a per-call extraction tier, lower it to the cost cap, and resolve the LLM passes it runs.

        @param extraction (object): "off", "regex", "spacy", or "llm".
        @return (tuple[str, LLMTasks]): the tier and its passes; raises ValidationError for llm without an LLM.
        """
        tiers.require_tier("extraction", extraction)
        tier = tiers.clamp("extraction", str(extraction), self._max_tier)
        if tier != "llm" or self._passes or self._extractor is not None:
            return tier, self._passes
        return tier, resolved_passes(self._llm_tasks, self._llm, self._llm_arg)

    def _contradiction_tier(self, mode: object) -> ContradictionMode:
        """Validate a contradiction mode and lower it to the cost cap.

        @param mode (object): "off", "warn", "supersede", or "llm".
        @return (ContradictionMode): the mode to apply; raises ValidationError for llm without an LLM.
        """
        require_contradiction_mode(mode)
        tier = self._task_tier("contradiction", str(mode))
        if tier == "llm" and self._judge_llm is None:
            raise needs_llm("contradiction 'llm'")
        return tier  # type: ignore[return-value]

    @classmethod
    def from_env(cls, **overrides: Unpack[_ConnectionOptions]) -> SelfGraph:
        """Build a graph from SELFGRAPH_* environment variables.

        Args:
            overrides: GraphSettings fields that take precedence over the environment.

        Returns:
            the constructed graph.
        """
        from .runtime import build_graph, misspelt_env, misspelt_env_text, settings_from_env

        settings = settings_from_env(**overrides)
        for name, meant in misspelt_env(settings.llm_api_key_env, auth_env=settings.auth_env):
            _log.warning(misspelt_env_text(name, meant))
        return build_graph(settings)

    @classmethod
    def connect(cls, **settings: Unpack[_ConnectionOptions]) -> SelfGraph:
        """Build a graph from store and LLM settings without importing a store class.

        Args:
            settings: GraphSettings fields such as store, uri, namespace, llm_model, and schema.

        Returns:
            the constructed graph.
        """
        from .runtime import SETTING_KEYS, GraphSettings, build_graph

        check_options("connect", settings, SETTING_KEYS)
        return build_graph(GraphSettings(**settings))

    async def initialize(self) -> None:
        """Create the store's ID constraints and indexes."""
        async with self._writing():
            await self._prepare()
            self._ready = True

    @traced_method("selfgraph.open")
    async def _prepare(self, incoming: object = None) -> None:
        """Initialize the store and load the namespace's stored schema.

        @param incoming (object): the schema the coming write stores, which strict mode accepts, or None.
        @return (None): nothing.
        """
        await self.store.initialize()
        _warn_unisolated(self.store)
        problem = namespace_problem(self.namespace)
        if (
            problem is not None
            and migration_receipt.get() is None
            and not await holds_rows(self.store, self.namespace)
            and await _ops.stored_schema(self.store, self.namespace) is None
        ):
            raise ValidationError(problem, field="namespace")
        await self._load_schema()
        require_schema_for_mode(self._schema_mode, self._schema or incoming)

    @asynccontextmanager
    async def _writing(self, read: bool = False, checks: bool = False) -> AsyncIterator[None]:
        """Count the body as a running call that close waits for; a call nested in another counts once.

        @param read (bool): True for a read, which fails with the read message when close stops waiting for it.
        @param checks (bool): True for a body that checks its arguments first, as every read does; on a closed graph
            it runs uncounted, so a bad argument is reported as such and its first use of the store as graph_closed.
        @return (AsyncIterator[None]): the scope.
        """
        outer = _WRITING.get() or {}
        nested = id(self) in outer
        if nested and read:
            yield
            return
        if not nested and self._closed:
            if not (read or checks):
                raise StoreError(CLOSED_MESSAGE, code="graph_closed")
            yield
            return
        done: Future[None] | None = None if nested else Future()
        if done is not None:
            self._writes.add(done)
        token = _WRITING.set(outer if done is None else {**outer, id(self): done})
        try:
            yield
        except Exception as exc:
            if self._abandoned and not (isinstance(exc, StoreError) and exc.code == "graph_closed"):
                raise StoreError(CLOSED_READ_MESSAGE if read else CLOSED_WRITE_MESSAGE, code="graph_closed") from exc
            raise
        finally:
            _WRITING.reset(token)
            if done is not None:
                self._writes.discard(done)
                done.set_result(None)

    async def _load_schema(self) -> None:
        """Adopt the namespace's stored schema when none was passed, warning when the passed one differs.

        A stored schema that no longer validates fails only when none was passed; the next write replaces it.

        @return (None): nothing.
        """
        document = await _ops.stored_schema(self.store, self.namespace)
        try:
            stored = as_schema(document)
        except ValidationError:
            if self._schema is None:
                raise
            stored = None
        outdated = None if self._schema is None else outdated_schema(self.namespace, self._schema, document)
        if self._schema is None:
            self._schema = stored
        elif outdated is not None:
            _log.warning("%s; this graph's writes fail with schema_outdated", outdated)
        elif document is not None and stored != self._schema:
            changes = "" if stored is None else schema_changes(stored, self._schema)
            _log.warning(
                "namespace %r stores a different schema%s; "
                "this graph uses the one passed and stores it on its next write",
                self.namespace,
                f" ({changes})" if changes else "",
            )
        self._schema_unsaved = self._schema != stored

    async def _ensure_ready(self) -> None:
        """Initialize the store once on first use so callers need not call initialize.

        @return (None): nothing.
        """
        async with self._writing():
            if not self._ready:
                await self.initialize()

    async def _reader(self) -> GraphStore:
        """Return the store after ensuring it is initialized, for read operations.

        @return (GraphStore): the initialized store.
        """
        await self._ensure_ready()
        return self.store

    async def _read_at(
        self,
        as_of: object = None,
        known_at: object = None,
        valid_from: object = None,
        valid_to: object = None,
        valid_mode: object = "overlaps",
        at_commit: object = None,
    ) -> _ops.AsOf | None:
        """Parse the read's times, and read a default read at now while a scheduled fact may be ahead (see read_at).

        @param as_of (object): the valid time asked for, or None.
        @param known_at (object): the knowledge time asked for, or None.
        @param valid_from (object): the start of the event-time range asked for, or None.
        @param valid_to (object): the end of the range, or None.
        @param valid_mode (object): how a version matches the range (see parse_as_of).
        @param at_commit (object): a git commit whose indexed code sets known_at, or None.
        @return (AsOf | None): the time to read at, or None for the current versions.
        """
        at = _ops.parse_as_of(as_of, known_at, valid_from, valid_to, valid_mode)
        reader = await self._reader()
        if at_commit is not None:
            known = await commit_known_at(reader, self.namespace, at_commit, known_at)
            at = _ops.parse_as_of(as_of, known, valid_from, valid_to, valid_mode, stored=True)
        held = self._schedule if getattr(self.store, "seed_candidates", None) is None else None
        return await _ops.read_at(reader, self.namespace, at, held)

    def __del__(self) -> None:
        """Warn when a graph is dropped without close(), naming its store."""
        if not getattr(self, "_closed", True):
            warnings.warn(
                f"SelfGraph on {type(self.store).__name__} was not closed; call close() or use async with",
                ResourceWarning,
                stacklevel=1,
                source=self,
            )

    async def _close_store(self, closing: Future[None]) -> None:
        """Close the store and telemetry once inside the closing context.

        @param closing (Future[None]): the shared future representing this shutdown.
        @return (None): nothing.
        """
        token = _CLOSING.set(_CLOSING.get() | {closing})
        try:
            try:
                await release_store(self.store)
            finally:
                if self._telemetry is not None:
                    await self._telemetry.close()
        finally:
            _CLOSING.reset(token)
            self._closing_task = None

    async def close(self) -> None:
        """Wait for running reads and writes, close the store if no other open SelfGraph holds it; later calls fail.

        A call that starts while a shutdown is already running waits for that shutdown and receives its error if the
        shutdown fails; a call from inside the shutdown, from a write that shutdown still waits for, or after the
        shutdown finished returns at once.

        @return (None): nothing.
        """
        closing = self._closing
        if closing is not None:
            if closing.done() or closing in _CLOSING.get():
                return
            write = (_WRITING.get() or {}).get(id(self))
            if write is not None and write in self._writes:
                return
            await asyncio.shield(asyncio.wrap_future(closing))
            return
        self._closed = True
        closing = Future()
        self._closing = closing
        try:
            if self._writes:
                await asyncio.wait({asyncio.wrap_future(done) for done in self._writes.copy()}, timeout=_CLOSE_WAIT)
        finally:
            self._abandoned = bool(self._writes)

            def _finish(task: asyncio.Task[None]) -> None:
                if task.cancelled():
                    closing.set_exception(asyncio.CancelledError())
                elif (exc := task.exception()) is not None:
                    closing.set_exception(exc)
                else:
                    closing.set_result(None)

            task = asyncio.create_task(self._close_store(closing))
            self._closing_task = task
            task.add_done_callback(_finish)
            await asyncio.shield(asyncio.wrap_future(closing))

    async def __aenter__(self) -> SelfGraph:
        """Initialize the store and return the graph for use in an async with block, closing it when that fails."""
        try:
            await self.initialize()
        except BaseException:
            await self.close()
            raise
        return self

    async def __aexit__(self, *exc: object) -> None:
        """Close the store on exit from an async with block."""
        await self.close()

    @_store_call
    @counted("run_cypher")
    async def run_cypher(
        self,
        query: str,
        params: Mapping[str, JsonValue] | None = None,
        *,
        timeout: float | None = None,
        max_rows: int | None = None,
        **options: Unpack[_NoOptions],
    ) -> CypherResult:
        """Run one raw Cypher statement directly against the store, subject to size, nesting, time, and row limits.

        This runs the query verbatim: it can write, it is not scoped to the namespace, and it
        bypasses id derivation, versioning, and provenance. Prefer the typed resources for managed
        writes. The MCP run_cypher tool, by contrast, rejects write clauses. The query sees each
        backend's physical storage, including internal fields, and what it accepts differs per
        backend; see docs/backends.md. A query that runs past `timeout` or returns more than
        `max_rows` rows raises StoreError with code cypher_run_limit. A query that writes stores a new
        write token for this graph's namespace, so other graphs on the store drop what they cached. On a store that
        runs one write at a time, it waits for its turn like any other write.

        Args:
            query: the Cypher statement.
            params: query parameters.
            timeout: seconds the query may run, or None for the graph's cypher_timeout.
            max_rows: most rows the query may return, or None for the graph's cypher_max_rows.

        Returns:
            the resulting rows and counters.
        """
        if not isinstance(query, str):
            raise ValidationError(f"query must be a string, got {type_name(query)}")
        check_cypher_limits(query)
        if not query.strip():
            raise ValidationError("query cannot be empty")
        _ops._require_json_mapping("params", params, safe_ints=False)
        check_options("run_cypher", options, ["timeout", "max_rows"])
        timeout = self._cypher_limits[0] if timeout is None else timeout
        max_rows = self._cypher_limits[1] if max_rows is None else max_rows
        check_run_limits(timeout, max_rows)
        max_rows = int(max_rows)
        await self._ensure_ready()
        writes = cypher_writes(query)
        try:
            serial = writes and getattr(self.store, "lock_refreshes_reads", True) is False
            async with self.store.transaction() if serial else nullcontext():
                result = await self.store.run_cypher(query, params, timeout=timeout, max_rows=max_rows)
            writes = writes or bool(result.counters)
        finally:
            self._seed_index.clear()
            self._answer_index.clear()
            self._relation_types.clear()
            self._schedule.clear()
            if writes:
                await self._in_tx(_wrote_raw)
        if len(result.rows) > max_rows:
            raise cypher_rows_error(max_rows)
        return result

    @_store_call
    @counted("query")
    async def query(self, plan: QueryPlan | Mapping[str, Any], **options: Unpack[_NoOptions]) -> QueryResult:
        """Read rows with a typed plan instead of a Cypher string, on this graph's namespace only.

        The plan names one node, or one relation between two nodes, and the fields to filter, return, and sort on. The
        same plan runs on every store but Postgres, and cannot write. A relation is read in its current version.

        Args:
            plan: a QueryPlan, or a mapping with nodes, relations, where, select, order_by, and limit (1 to 1000).

        Returns:
            the rows, keyed by the selected fields, with the query and parameters the store ran.
        """
        check_options("query", options, [])
        given = as_input(QueryPlan, plan, "query plan")
        if given is None:
            raise ValidationError("query plan cannot be null", field="plan")
        reader = await self._reader()
        wanted = resolve_plan(given, self._schema)
        read = getattr(reader, "read_plan", None)
        if read is None:
            raise StoreError(f"{type(reader).__name__} cannot run a query plan", code="unsupported_read")
        query, params, rows = await read(self.namespace, wanted)
        columns = list(dict.fromkeys(given.select))
        return QueryResult(
            columns=columns,
            rows=[{name: row[f"c{i}"] for i, name in enumerate(columns)} for row in rows],
            query=query,
            params=params,
        )

    @overload
    async def retrieve(
        self, query: str, *, entity_ids: None = None, **options: Unpack[_RetrieveOptions]
    ) -> RetrievalResult: ...

    @overload
    async def retrieve(
        self, query: None = None, *, entity_ids: list[str], **options: Unpack[_RetrieveOptions]
    ) -> RetrievalResult: ...

    @traced_method("selfgraph.retrieve", retrieve_attributes)
    @_store_call
    async def retrieve(
        self,
        query: str | None = None,
        *,
        entity_ids: list[str] | None = None,
        strategy: Literal["bfs", "dfs", "ppr"] | None = None,
        depth: int = 3,
        k: int = 20,
        max_nodes: int = 200,
        budget_tokens: int = 3000,
        as_of: date | str | None = None,
        known_at: date | str | None = None,
        valid_from: date | str | None = None,
        valid_to: date | str | None = None,
        valid_mode: Literal["overlaps", "starts"] = "overlaps",
        at_commit: str | None = None,
        seeds: tiers.SeedTier | None = None,
        skip_hubs: bool = False,
        numbered: bool | int = False,
        number_passages_only: bool = False,
        rerank: tiers.RerankTier | None = None,
        diversity: float = 0.0,
        context_format: ContextFormat | ContextRenderer = "prompt",
        explain: bool = False,
        max_passages: int = 40,
        types: list[str] | None = None,
        relation_types: list[str] | None = None,
        source_ids: list[str] | None = None,
        **options: Unpack[_NoOptions],
    ) -> RetrievalResult:
        """Retrieve graph context for a query via keyword seeds, or from given entities, and bounded traversal.
        See also search for ranked hits without context, and neighbors for a filtered walk from one entity.

        Args:
            query: the natural-language query to seed from. Supply exactly one of query and entity_ids.
            entity_ids: the entities to start from instead, each a seed at score 1.0 kept in
                seeds whatever k is; ids are canonicalized as neighbors does, and a missing one raises NotFoundError.
            strategy: "bfs" or "dfs" traversal order, "ppr" for personalized PageRank ranking, or
                None for the level's default.
            depth: the maximum number of hops from a seed.
            k: the maximum number of seed entities.
            max_nodes: the maximum number of entities to collect.
            budget_tokens: the assembled-context token budget.
            as_of: a point in time to read the graph at on the valid-time axis (relations and
                preferences valid then, with their entities; naive means UTC), or None for now.
            known_at: read only what the graph held at this time: versions, retirements,
                and certifications written later are left out (naive means UTC). Alone, it also sets as_of.
            valid_from: read the relation and preference versions valid at some time from here, inclusive,
                to valid_to, exclusive, instead of at as_of; either bound alone is open on the other side.
            valid_to: the exclusive end of that range.
            valid_mode: "overlaps" matches a version valid at some time in the range, "starts" one that took
                effect in it.
            at_commit: read the code graph as of this git commit: known_at becomes the end of the last
                index run with a clean work tree at it, or at its nearest indexed ancestor.
            seeds: how to seed: "bm25", "synonyms" to also expand schema synonyms, "embeddings"
                to fuse embedder similarity with BM25, or None for the graph's tier.
            skip_hubs: do not walk through hubs, entities with at least 50 relations, other than seeds.
            numbered: True to number each context record in its header ("#n") and list it in
                evidence, or a whole number to start the numbering from.
            number_passages_only: with numbered, number and list only the source passages, so an answer cites
                source text; the graph lines stay unnumbered.
            rerank: reorder the context records before the budget: "off", "lexical" for BM25,
                "embeddings" for embedder similarity, or None for the graph's tier.
            diversity: how far to move a context record that repeats the words of a higher one down before the
                budget, from 0 for not at all to 1 for word overlap alone.
            context_format: a named or caller-supplied renderer.
            explain: give each seed the parts of its score in parts: words (BM25), substring, phrase, and
                embedding.
            max_passages: the most source passages to quote, 0 for graph records only.
            types: keep only entities of these types and the relations among them; the walk still passes through
                others, and entity_ids are always kept. A schema alias matches its type, and a type its subtypes.
            relation_types: walk and keep only relations of these types; with a schema, an alias matches its type.
            source_ids: keep only the passages of these sources, and the facts and entities with evidence from them
                or that a kept fact names.

        Returns:
            the seeds, the collected subgraph, the assembled context, and the hubs reached, with
            context_tokens, omitted_records (the records the budget left out), and max_nodes_reached.
        """
        check_options(
            "retrieve",
            options,
            [
                "entity_ids",
                "strategy",
                "depth",
                "k",
                "max_nodes",
                "budget_tokens",
                "as_of",
                "known_at",
                "valid_from",
                "valid_to",
                "valid_mode",
                "at_commit",
                "seeds",
                "skip_hubs",
                "numbered",
                "number_passages_only",
                "rerank",
                "diversity",
                "context_format",
                "explain",
                "max_passages",
                "types",
                "relation_types",
                "source_ids",
            ],
        )
        if query is None and entity_ids is None:
            raise ValidationError("pass a query or entity_ids", field="query")
        if query is not None and entity_ids is not None:
            raise ValidationError("pass a query or entity_ids, not both", field="entity_ids")
        if entity_ids is not None:
            _ops._require_list("entity_ids", entity_ids)
            if not entity_ids:
                raise ValidationError("entity_ids must name at least one entity", field="entity_ids")
            entity_ids = list(dict.fromkeys(canonical_entity_id(eid) for eid in entity_ids))
        elif not isinstance(query, str):
            raise ValidationError(f"query must be a string, got {type_name(query)}")
        elif not query.strip():
            raise ValidationError("query cannot be empty")
        walk_strategy = self._strategy if strategy is None else strategy
        seed_tier = self._seeds if seeds is None else self._seed_tier(seeds)
        rerank_tier = self._rerank if rerank is None else self._rerank_tier(rerank)
        if not isinstance(walk_strategy, str):
            raise ValidationError(f"strategy must be a string, got {type_name(walk_strategy)}", field="strategy")
        for name, value in (
            ("depth", depth),
            ("k", k),
            ("max_nodes", max_nodes),
            ("budget_tokens", budget_tokens),
            ("max_passages", max_passages),
        ):
            _ops._require_int(name, value)
        depth = int(depth)
        k = int(k)
        max_nodes = int(max_nodes)
        budget_tokens = int(budget_tokens)
        _require_filters(types=types, relation_types=relation_types, source_ids=source_ids)
        _ops._require_bool("skip_hubs", skip_hubs)
        _ops._require_bool("number_passages_only", number_passages_only)
        _ops._require_bool("explain", explain)
        _require_unit("diversity", diversity, finite=True, field="diversity")
        first = first_number(numbered)
        validate_context_format(context_format)
        as_of = await self._read_at(as_of, known_at, valid_from, valid_to, valid_mode, at_commit)
        return await _retrieve(
            self,
            query,
            entity_ids=entity_ids,
            strategy=walk_strategy,
            depth=depth,
            k=k,
            max_nodes=max_nodes,
            budget_tokens=budget_tokens,
            as_of=as_of,
            seeds=seed_tier,
            skip_hubs=skip_hubs,
            numbered=first,
            number_passages_only=number_passages_only,
            rerank=rerank_tier,
            diversity=diversity,
            context_format=context_format,
            explain=explain,
            max_passages=int(max_passages),
            types=types,
            relation_types=None
            if relation_types is None
            else frozenset(form for t in relation_types for form in relation_type_forms(t, self.schema)),
            source_ids=source_ids,
        )

    @counted("check_citations")
    async def check_citations(
        self, answer: str, evidence: CitationEvidence, **options: Unpack[_NoOptions]
    ) -> CitationReport:
        """Check an answer's [n] citations against numbered retrieve evidence, without an LLM.

        Args:
            answer: the answer, citing context records as [n], [n, m], [n-m], [^n], or 【n】.
            evidence: the RetrievalResult of retrieve(numbered=True), its JSON, or its evidence list.

        Returns:
            ok, unknown numbers, uncited sentences, and unsupported cited sentences.
        """
        check_options("check_citations", options, [])
        return check_citations(answer, evidence)

    @traced_method("selfgraph.search", search_attributes)
    @_store_call
    async def search(
        self,
        query: str,
        *,
        types: list[str] | None = None,
        kinds: list[Literal["entity", "passage"]] | None = None,
        k: int = 20,
        seeds: tiers.SeedTier | None = None,
        rerank: tiers.RerankTier | None = None,
        as_of: date | str | None = None,
        known_at: date | str | None = None,
        valid_from: date | str | None = None,
        valid_to: date | str | None = None,
        valid_mode: Literal["overlaps", "starts"] = "overlaps",
        explain: bool = False,
        source_ids: list[str] | None = None,
        **options: Unpack[_NoOptions],
    ) -> SearchResult:
        """Rank the entities and source passages that match a query, without walking the graph or building context.
        Decisions, preferences, and relations are not hits; retrieve returns them. See also entities.find for identity
        lookup, retrieve for context, and check_answerable for coverage rather than ranked relevance.

        Args:
            query: the query.
            types: keep only entities of these types; with a schema, an alias matches its type, and a type its subtypes.
            kinds: "entity", "passage", or both (the default).
            k: the most hits to return.
            seeds: the seeding tier that finds entities, or None for the graph's tier.
            rerank: the tier that reorders the hits, or None for the graph's tier.
            as_of: read the graph at this valid time, as retrieve does, or None for now.
            known_at: read only what the graph held at this time; alone, it also sets as_of.
            valid_from: read the graph over a range of event time from here, as retrieve does.
            valid_to: the exclusive end of that range.
            valid_mode: "overlaps" or "starts", as retrieve takes it.
            explain: give each hit the parts of its score in parts: words (BM25), substring, phrase, embedding,
                and rerank.
            source_ids: keep only the passages of these sources and the entities with evidence from them.

        Returns:
            the hits as {kind, id, score, matched, entity or passage}, best first, ties by id, and
            the tiers that ran.
        """
        check_options(
            "search",
            options,
            [
                "types",
                "kinds",
                "k",
                "seeds",
                "rerank",
                "as_of",
                "known_at",
                "valid_from",
                "valid_to",
                "valid_mode",
                "explain",
                "source_ids",
            ],
        )
        if not isinstance(query, str):
            raise ValidationError(f"query must be a string, got {type_name(query)}")
        if not query.strip():
            raise ValidationError("query cannot be empty")
        _require_filters(types=types, kinds=kinds, source_ids=source_ids)
        wrong = next((kind for kind in kinds or () if kind not in KINDS), None)
        if wrong is not None:
            raise ValidationError(f"kinds must be entity or passage, got {wrong!r}", field="kinds")
        _ops._require_int("k", k)
        if k < 1:
            raise ValidationError(f"k must be >= 1, got {k}", field="k")
        _ops._require_bool("explain", explain)
        seed_tier = self._seeds if seeds is None else self._seed_tier(seeds)
        rerank_tier = self._rerank if rerank is None else self._rerank_tier(rerank)
        at = await self._read_at(as_of, known_at, valid_from, valid_to, valid_mode)
        return await _search(
            self,
            query,
            types=types,
            kinds=tuple(kinds or KINDS),
            k=int(k),
            seeds=seed_tier,
            rerank=rerank_tier,
            as_of=at,
            explain=explain,
            source_ids=source_ids,
        )

    @_store_call
    @counted("check_answerable")
    async def check_answerable(
        self,
        question: str,
        *,
        terms: list[str] | None = None,
        as_of: date | str | None = None,
        known_at: date | str | None = None,
        depth: int = 3,
        **options: Unpack[_NoOptions],
    ) -> AnswerabilityReport:
        """Judge, without an LLM, whether the graph holds what a question asks about, before answering from it.
         See also search for ranked relevance; this checks term coverage and connectivity rather than ranking hits.

         Each term of the question (or each given term) is matched against entity names and aliases, then entity
         types, definitions, relation types, and property and preference keys, then the quotable source passages, then
         the string property values of entities; a
        schema term covers a word only when the graph holds something of it, and once a term matches an entity only a
         passage that names a matched entity covers a term. Entities that different terms match, or
         whose values hold them, must connect within depth hops, and not only through a hub, and the terms passages
         cover must share one passage. The verdict is
         answerable, partial (some terms missing), uncertain (all covered but not connected, only through a hub, or
         over passages that share none), or not_answerable (no term covered by the graph or a passage). With
         embedding seeds, a report with missing terms carries a note that the check is lexical.

         Args:
             question: the question.
             terms: the phrases to check, such as a model extracted, or None to take each run of
                 question words that spells a stored name, and every other content word.
             as_of: judge the graph as it stood at this time (naive means UTC), or None.
             known_at: judge only what the graph held at this time; alone, it also sets as_of.
             depth: the most hops between matched entities.

         Returns:
             the verdict, each term's coverage, the missing terms, the hops between joined terms, the hub-only pairs,
             the matched stored values, what is missing and why with a close stored name, and the terms several
             entities match.
        """
        check_options("check_answerable", options, ["terms", "as_of", "known_at", "depth"])
        if not isinstance(question, str) or not question.strip():
            raise ValidationError("question must be a non-empty string")
        if terms is not None:
            _ops._require_list("terms", terms)
            if not terms or not all(isinstance(t, str) and t.strip() for t in terms):
                raise ValidationError("terms must be a non-empty list of non-empty strings")
            terms = list(dict.fromkeys(t.strip() for t in terms))
            if len(terms) > MAX_TERMS:
                raise ValidationError(f"terms must name at most {MAX_TERMS} phrases, got {len(terms)}", field="terms")
            long = next((t for t in terms if len(t) > MAX_TERM_CHARS), None)
            if long is not None:
                raise ValidationError(
                    f"a term is too long ({len(long)} characters); keep terms at most {MAX_TERM_CHARS} characters",
                    field="terms",
                )
        require_hops("depth", depth)
        depth = int(depth)
        as_of = await self._read_at(as_of, known_at)
        report = await _check_answerable(self, question, terms=terms, as_of=as_of, depth=depth)
        if report.missing and self._seeds == "embeddings":
            report.note = _LEXICAL_NOTE
        return report

    @traced_method("selfgraph.neighbors", neighbors_attributes)
    @_store_call
    async def neighbors(
        self,
        entity_id: str,
        *,
        depth: int = 1,
        direction: Literal["out", "in", "both"] = "both",
        types: list[str] | None = None,
        limit: int = 100,
        as_of: date | str | None = None,
        known_at: date | str | None = None,
        valid_from: date | str | None = None,
        valid_to: date | str | None = None,
        valid_mode: Literal["overlaps", "starts"] = "overlaps",
        at_commit: str | None = None,
        **options: Unpack[_NoOptions],
    ) -> NeighborsResult:
        """List the entities within depth hops of one entity, nearest first, with the relations walked to them.
        See also retrieve(entity_ids=) for budgeted context; this walks from a known entity with direction and relation
        filters.

        Args:
            entity_id: the entity to start from.
            depth: the most hops, from 1 to 4.
            direction: "out" for what it points at, "in" for what points at it, or "both".
            types: relation types to follow (e.g. FILED for Company to Filing). Entity types do not
                filter the results here. Schema aliases match their relation type. None follows all types.
            limit: the most entities to return, nearest first, then by id.
            as_of: walk the relations valid at this time (naive means UTC), as retrieve
                does, or None for the current ones.
            known_at: walk only what the graph held at this time; alone, it also sets as_of.
            valid_from: walk the relations valid at some time over a range of event time from here, as retrieve does.
            valid_to: the exclusive end of that range.
            valid_mode: "overlaps" or "starts", as retrieve takes it.
            at_commit: walk the code graph as of this git commit, as retrieve reads it.

        Returns:
            the start, each entity reached with its distance, the relations walked, and
            whether limit cut the list; raises NotFoundError when the entity does not exist.
        """
        check_options(
            "neighbors",
            options,
            [
                "depth",
                "direction",
                "types",
                "limit",
                "as_of",
                "known_at",
                "valid_from",
                "valid_to",
                "valid_mode",
                "at_commit",
            ],
        )
        entity_id = canonical_entity_id(entity_id)
        require_hops("depth", depth)
        await self._ensure_ready()
        follow = followed(direction, types, self.schema)
        _ops._require_int("limit", limit)
        if limit < 1:
            raise ValidationError(f"limit must be >= 1, got {limit}", field="limit")
        at = await self._read_at(as_of, known_at, valid_from, valid_to, valid_mode, at_commit)
        return await _neighbors(self, entity_id, depth=depth, direction=direction, types=follow, limit=limit, as_of=at)

    @traced_method("selfgraph.find_path", path_attributes)
    @_store_call
    async def find_path(
        self,
        from_id: str,
        to_id: str,
        *,
        max_depth: int = 4,
        direction: Literal["out", "in", "both"] = "both",
        types: list[str] | None = None,
        as_of: date | str | None = None,
        known_at: date | str | None = None,
        **options: Unpack[_NoOptions],
    ) -> PathResult:
        """Find one shortest path between two entities; among equal paths, the lowest ids at each step win.

        Args:
            from_id: the entity the path starts at.
            to_id: the entity it ends at.
            max_depth: the most hops, from 1 to 4.
            direction: "both" walks relations either way, "out" only the way they point, "in" only against.
            types: follow only relations of these types; with a schema, an alias matches its
                type. None follows every type.
            as_of: walk the relations valid at this time (naive means UTC), or None for now.
            known_at: walk only what the graph held at this time; alone, it also sets as_of.

        Returns:
            the ends, found, and the steps, each a relation, the way it was walked, and the entity it
            reaches; found is false with no steps when no path fits. Raises NotFoundError when an end does not exist.
        """
        check_options("find_path", options, ["max_depth", "direction", "types", "as_of", "known_at"])
        from_id, to_id = canonical_entity_id(from_id), canonical_entity_id(to_id)
        require_hops("max_depth", max_depth)
        await self._ensure_ready()
        follow = followed(direction, types, self.schema)
        at = await self._read_at(as_of, known_at)
        return await _find_path(self, from_id, to_id, max_depth=max_depth, direction=direction, types=follow, as_of=at)

    @_store_call
    @counted("diff")
    async def diff(
        self,
        since: date | str,
        until: date | str | None = None,
        *,
        entity: str | None = None,
        cursor: str | None = None,
        limit: int | None = None,
        **options: Unpack[_NoOptions],
    ) -> GraphDiff:
        """List the history stored in the known-time window (since, until], defaulting until to now.

        @param since (date | str): exclusive lower bound, naive times read as UTC.
        @param until (date | str | None): inclusive upper bound, or now; with a cursor, the cursor's.
            With a cursor, a relative since or until is read as the cursor's, so every page keeps one window.
        @param entity (str | None): keep only the changes that involve this entity id, or None for all of them.
        @param cursor (str | None): the next_cursor of a previous page of the same window and entity, or None.
        @param limit (int | None): the most changes in one page, 1 to 1000, in timeline order, or None for all.
        @return (GraphDiff): the change lists per kind: entities, relations, certifications, deletes, and history,
            with next_cursor set when a later page holds more.
        """
        check_options("diff", options, ["entity", "cursor", "limit"])
        at = now()
        start = _ops.parse_time(since, "since", at)
        end = _ops.parse_time(until, "until", at)
        if start is None:
            raise ValidationError("since is required")
        start = aware(start).astimezone(timezone.utc)
        eid = None if entity is None else canonical_entity_id(entity)
        size = None if limit is None else page_limit(limit)
        end = (
            None
            if end is None or (cursor is not None and _ops.is_relative_time(until))
            else aware(end).astimezone(timezone.utc)
        )
        after = decode_diff_cursor(cursor, None if _ops.is_relative_time(since) else start, end, eid)
        start, end = (start, at if end is None else end) if after is None else after[:2]
        if end < start and until is None and after is None:
            raise ValidationError(f"since {json_iso(start)} is in the future; pass a time before now", field="since")
        if end < start:
            raise ValidationError("until must be at or after since")
        result = await graph_diff(await self._reader(), self.namespace, start, end)
        if eid is not None:
            about_entity(result, eid)
        if size is None and after is None:
            return result
        return page(result, eid, None if after is None else after[2], size)

    @_store_call
    @counted("readiness")
    async def readiness(self) -> Readiness:
        """Report whether the graph can answer: the store is reachable and the namespace holds entities, with counts
        and lint (orphan entities, relations without evidence, decisions with a retired step, off-schema types,
        unresolved placeholders, display columns a Postgres store finds names in without a pg_trgm index, and for an
        empty namespace the namespaces holding data whose names differ from it only by case or separators).

        An unreachable store is reported, not raised. This reads every item in the namespace and writes nothing. A store
        that refuses to read every item (unsupported_read) is reported ready and reachable, with no counts and only the
        index lint.

        @return (Readiness): ready, reachable, any connection error, the graph's tiers, the counts, and the lint issues.
        """
        fields = {
            "store": type(self.store).__name__,
            "namespace": self.namespace,
            "has_schema": self._schema is not None,
        }
        indexes: list[LintIssue] = []
        try:
            reader = await self._reader()
            fields["has_schema"] = self._schema is not None
            indexes = await index_lint(reader)
            counts, issues = await inspect(reader, self.namespace, self._schema)
            similar = [] if counts["entities"] else await namespace_lint(reader, self.namespace)
        except StoreError as exc:
            scans = exc.code == "unsupported_read"
            return Readiness(
                ready=scans,
                reachable=scans,
                error=str(exc),
                error_code=exc.code,
                tiers=self.tiers,
                lint=indexes,
                **fields,
            )
        lint = [*issues, *indexes, *similar]
        ready = counts["entities"] > 0
        return Readiness(ready=ready, reachable=True, tiers=self.tiers, counts=counts, lint=lint, **fields)

    @overload
    async def suggest_schema(
        self, *, extend: bool = False, min_count: int = 1, counts: Literal[False] = False
    ) -> Schema: ...

    @overload
    async def suggest_schema(
        self, *, extend: bool = False, min_count: int = 1, counts: Literal[True]
    ) -> SchemaSuggestion: ...

    @_store_call
    @counted("suggest_schema")
    async def suggest_schema(
        self, *, extend: bool = False, min_count: int = 1, counts: bool = False, **options: Unpack[_NoOptions]
    ) -> Schema | SchemaSuggestion:
        """Suggest a schema from what the namespace stores, reading every entity and current relation a page at a time.

        Each entity type gets its property names, each typed integer, float, boolean, datetime, string, or json as
        its values need, and required when every entity of the type holds it. Each relation type gets the from and
        to types seen. Placeholders are left out. Nothing is written.

        @param extend (bool): return only what the graph schema does not declare yet: new types, relation types,
            endpoint types, and properties. Needs a graph schema.
        @param min_count (int): the fewest entities, relations, or values a type or property needs, at least 1.
        @param counts (bool): also count the stored items behind each type, property, and endpoint type suggested.
        @return (Schema | SchemaSuggestion): the suggested schema, every list in name order; with counts, that
            schema as draft beside its counts.
        """
        check_options("suggest_schema", options, ["extend", "min_count", "counts"])
        _ops._require_bool("extend", extend)
        _ops._require_bool("counts", counts)
        _ops._require_int("min_count", min_count)
        if min_count < 1:
            raise ValidationError(f"min_count must be >= 1, got {min_count}", field="min_count")
        reader = await self._reader()
        if extend and self._schema is None:
            raise ValidationError("extend needs a graph schema to compare against", code="schema_required")
        entities = await scan_entities(reader, self.namespace)
        relations = await scan_relations(reader, self.namespace, await self._read_at())
        found = suggest_from_graph(entities, relations, self._schema, extend=extend, min_count=int(min_count))
        return found if counts else found.draft

    @_store_call
    @counted("namespaces")
    async def namespaces(self) -> list[NamespaceInfo]:
        """List every namespace in the store that holds entities, sources, or decisions, not only this graph's.

        Each one carries its counts of entities, current relations and preferences, their retired versions, decisions,
        sources, and passages, read with a few count queries rather than a read of every item. A namespace with nothing
        stored is not listed.

        @return (list[NamespaceInfo]): the namespaces in name order.
        """
        return await _ops.list_namespaces(await self._reader())

    @_store_call
    @counted("export_obsidian")
    async def export_obsidian(self) -> dict[str, str]:
        """Render the namespace as an Obsidian vault: a note per entity with its links, and a note per decision.

        Only current relations and preferences are written. Nothing is written to disk; the CLI's export obsidian
        command writes the notes to a folder.

        @return (dict[str, str]): each note's path relative to the vault, with its Markdown.
        """
        reader = await self._reader()
        ns = self.namespace
        entities = await scan_entities(reader, ns)
        relations = await scan_relations(reader, ns)
        preferences = await _ops._paged(
            partial(_ops.list_preferences, reader, ns, subject_entity=None, key=None, stance=None)
        )
        decisions = await _ops._paged(partial(_ops.list_traces, reader, ns, actor_entity=None, status=None))
        return obsidian_vault(entities, relations, preferences, decisions)

    @_store_call
    @counted("export_facts")
    async def export_facts(self) -> ExportFacts:
        """Export the namespace's current state as facts that insert.facts reads back, each list ordered by id.

        Entities come with aliases, external ids, and properties; current relations with properties, evidence, and
        certifications; then current preferences, and decisions with their steps. Ids are kept, and retired versions
        and source history are left out, so inserting the export into an empty namespace and exporting again gives
        the same JSON but for exported_at, the time that keeps a later insert from undoing newer writes.

        @return (ExportFacts): the facts, whose model_dump keeps only the fields each record sets.
        """
        exported_at = now()
        reader = await self._reader()
        ns = self.namespace
        evidence: dict[str, list] = {}
        for row in [r async for chunk in _ops.scan_nodes(reader, ns, L_EVIDENCE) for r in chunk]:
            if not _ops.is_hand(row):
                evidence.setdefault(row["target_id"], []).append(decode_evidence(row))
        return facts_document(
            await scan_entities(reader, ns),
            await scan_relations(reader, ns),
            evidence,
            await _ops._paged(partial(_ops.list_preferences, reader, ns, subject_entity=None, key=None, stance=None)),
            await _ops._paged(partial(_ops.list_traces, reader, ns, actor_entity=None, status=None)),
            exported_at,
        )

    @_store_call
    @counted("export_snapshot")
    async def export_snapshot(
        self, *, allow_inconsistent: bool = False, **options: Unpack[_NoOptions]
    ) -> list[SnapshotRow]:
        """Export every stored row of the namespace, for a backup that import_snapshot restores in full.

        Unlike export_facts, the snapshot keeps retired relation versions, sources with their versions and passages,
        evidence, merge records, profiles, and decisions, each with its stored timestamps, so a restored graph
        answers as_of, known_at, and passage search as the original did. Every row comes from one committed state:
        SQLite reads in one transaction, and Kuzu, LadybugDB, HydraDB, and FalkorDB keep SelfGraph's writers waiting
        until the rows are read. Any other store raises StoreError with code inconsistent_snapshot before it reads.

        @param allow_inconsistent (bool): export from any store without waiting or holding writers, so a write during
            the export can leave an old row beside a new one.
        @return (list[SnapshotRow]): the header row, node and edge rows, then the end row with their counts.
        """
        check_options("export_snapshot", options, ["allow_inconsistent"])
        _ops._require_bool("allow_inconsistent", allow_inconsistent)
        return await export_rows(await self._reader(), self.namespace, allow_inconsistent)

    @_store_call
    @counted("import_snapshot")
    async def import_snapshot(
        self, rows: Sequence[SnapshotRow | dict[str, Any]], *, replace: bool = False, **options: Unpack[_NoOptions]
    ) -> SnapshotImport:
        """Restore an export_snapshot into this graph's namespace, which must hold no data unless replace is passed.

        Rows are written as stored, with their ids, versions, and timestamps; nothing is extracted, merged, or
        validated against the schema. The namespace may differ from the one the snapshot was exported from. The
        snapshot's stored schema is restored and adopted only when this graph has none. Rows cut off before the end
        row, whose end row counts differ, or that a read would reject as malformed raise ValidationError before
        anything is written.

        @param rows (Sequence[SnapshotRow | dict[str, Any]]): the rows export_snapshot returned, or their JSON objects.
        @param replace (bool): drop what the namespace holds and restore the snapshot in its place, in one
            transaction on transactional stores; on an auto-commit store a failed restore leaves the namespace dropped.
        @return (SnapshotImport): the nodes and edges written.
        """
        check_options("import_snapshot", options, ["replace"])
        _ops._require_bool("replace", replace)
        checked = check_snapshot(rows)
        async with self._writing():
            if not self._ready:
                await self._prepare(snapshot_schema(checked))
            _warm_write_patterns()
            written = await self._run_tx(lambda tx: self._restore(tx, checked, replace), True)
            if self._schema is None:
                await self._load_schema()
            self._ready = True
        return written

    async def _restore(self, tx: GraphPrimitives, rows: list[dict[str, Any]], replace: bool) -> SnapshotImport:
        """Write checked snapshot rows into the namespace, first dropping what it holds when replace is set.

        @param tx (GraphPrimitives): the write's transaction.
        @param rows (list[dict[str, Any]]): node and edge rows from check_snapshot.
        @param replace (bool): drop the namespace first, storing this graph's schema again when it has one.
        @return (SnapshotImport): the nodes and edges written.
        """
        if replace:
            await drop_rows(tx, self.namespace)
            await self._save_schema(tx)
        return await restore_rows(tx, self.namespace, rows)

    @_store_call
    @counted("drop_namespace")
    async def drop_namespace(
        self, *, dry_run: bool = False, confirm: str | None = None, **options: Unpack[_NoOptions]
    ) -> DropNamespaceResult:
        """Delete all rows of the namespace, tombstones and schema included, in one transaction on transactional stores.

        @param dry_run (bool): count what the drop would delete and write nothing.
        @param confirm (str | None): the namespace name, which must equal this graph's namespace when given.
        @return (DropNamespaceResult): the nodes deleted, or that would be, with the counts by kind.
        """
        check_options("drop_namespace", options, ["dry_run", "confirm"])
        _ops._require_bool("dry_run", dry_run)
        if confirm is not None and not isinstance(confirm, str):
            raise ValidationError(f"confirm must be a string, got {type_name(confirm)}", field="confirm")
        if confirm is not None and confirm != self.namespace:
            raise ValidationError(
                f"confirm {confirm!r} does not match the active namespace {self.namespace!r}; nothing was dropped",
                field="confirm",
            )
        if dry_run:
            counts = await drop_rows(await self._reader(), self.namespace, dry_run=True)
        else:
            counts = await self._in_tx(lambda tx: drop_rows(tx, self.namespace), bump=False)
        return DropNamespaceResult(namespace=self.namespace, **counts)

    async def _schema_pending(self, runner: GraphPrimitives) -> bool:
        """Tell whether the next write stores the graph's schema.

        @param runner (GraphPrimitives): graph runner.
        @return (bool): True when the schema differs from the stored one or none is stored.
        """
        if self._schema is None:
            return False
        return self._schema_unsaved or await _ops.stored_schema(runner, self.namespace) is None

    async def _save_schema(self, tx: GraphPrimitives) -> None:
        """Store the graph's schema when it differs from the stored one, refusing to replace a higher version.

        @param tx (GraphPrimitives): the write's transaction.
        @return (None): nothing.
        """
        if self._schema is None:
            return
        stored = await _ops.stored_schema(tx, self.namespace)
        if self._schema_unsaved or stored is None:
            require_schema_not_older(self.namespace, self._schema, stored)
            await _ops.store_schema(tx, self.namespace, self._schema)

    async def _in_tx(self, fn: Callable[[GraphPrimitives], Awaitable[_T]], *, bump: bool = True) -> _T:
        """Run a write as one of the graph's running writes, which close waits for.

        @param fn (Callable[[GraphPrimitives], Awaitable[_T]]): the write, given the transaction.
        @param bump (bool): store a new write token for the namespace, False for a write that deletes it.
        @return (_T): the write's result.
        """
        async with self._writing():
            await self._ensure_ready()
            await asyncio.to_thread(_warm_write_patterns)
            return await self._run_tx(fn, bump)

    async def _run_tx(self, fn: Callable[[GraphPrimitives], Awaitable[_T]], bump: bool) -> _T:
        """Run a write in a transaction, retrying a TransientError with jittered exponential backoff.

        @param fn (Callable[[GraphPrimitives], Awaitable[_T]]): the write, given the transaction.
        @param bump (bool): store a new write token for the namespace, False for a write that deletes it.
        @return (_T): the write's result.
        """
        bump = bump and getattr(self.store, "seed_candidates", None) is None
        held = _ops._GEN_TRACK.get() if bump else None
        track = held if held is not None and held[3] is self else None
        attempt = 0
        while True:
            try:
                async with AsyncExitStack() as stack:
                    with span("selfgraph.write.lock"):
                        tx = await stack.enter_async_context(self.store.transaction())
                    await stack.enter_async_context(_ops.claim_scope())
                    expected = track[0] if track else None
                    ok = bool(track and track[1] and await _ops.write_generation(tx, self.namespace) == expected)
                    if bump and getattr(self.store, "lock_refreshes_reads", True) is False:
                        slot, tok = await _ops.bump_write_generation(tx, self.namespace)
                        expected = _ops._apply_gen(expected, slot, tok) if track else expected
                    await self._save_schema(tx)
                    result = await fn(tx)
                    if bump:
                        if track and ok:
                            ok = await _ops.write_generation(tx, self.namespace) == expected
                        slot, tok = await _ops.bump_write_generation(tx, self.namespace)
                        expected = _ops._apply_gen(expected, slot, tok) if track else expected
                if track is not None:
                    track[0], track[1], track[2] = expected, ok, True
                self._schema_unsaved = False
                return result
            except TransientError as exc:
                if getattr(self.store, "waits_for_writers", False):
                    raise
                if attempt == _MAX_TX_RETRIES - 1:
                    raise TransientError(
                        f"write contention: could not commit after {_MAX_TX_RETRIES} retries; "
                        "retry the write or serialize concurrent writers to this edge",
                        code=exc.code,
                    ) from exc
                backoff = min(_TX_RETRY_BASE_DELAY * 2**attempt, _TX_RETRY_MAX_DELAY)
                with span(
                    "selfgraph.write.retry", {"selfgraph.attempt": attempt + 1, "selfgraph.retry.code": exc.code}
                ):
                    await asyncio.sleep(random.uniform(0, backoff))
                attempt += 1
            finally:
                self._seed_index.clear()
                self._answer_index.clear()
                self._relation_types.clear()
                self._schedule.clear()

    async def _write(self, op: Callable[..., Awaitable[_T]], *args: object, **kwargs: object) -> _T:
        """Run an _ops write inside a transaction with the namespace injected.

        @param op (Callable[..., Awaitable[_T]]): an _ops write taking (tx, namespace, ...).
        @return (_T): the op's result.
        """

        return await self._in_tx(lambda tx: self._noted(tx, op, *args, **kwargs))

    async def _noted(self, runner: GraphPrimitives, op: Callable[..., Awaitable[_T]], *args: Any, **kwargs: Any) -> _T:
        """Run a write, or the plan of one, and add the warnings it raised to the records it returns.

        @param runner (GraphPrimitives): the transaction, or a reader for a plan.
        @param op (Callable[..., Awaitable[_T]]): the operation, given the runner, the namespace, and the arguments.
        @param args (Any): its positional arguments.
        @param kwargs (Any): its keyword arguments.
        @return (_T): its result.
        """
        found: list[InsertWarning] = []
        token = _WRITE_WARNINGS.set(found)
        try:
            since = now()
            result = await op(runner, self.namespace, *args, **kwargs)
            records: list[Any] = result if isinstance(result, list) else [result]
            _ops.stamp_outcomes(records, since)
            for record in records:
                if hasattr(record, "warnings"):
                    record.warnings.extend(w for w in found if w not in record.warnings)
            return result
        finally:
            _WRITE_WARNINGS.reset(token)

    async def _schema_check(self, runner: GraphPrimitives, facts: Extraction, before: Extraction | None = None) -> None:
        """Check a single entity or relation write against the graph schema, logging warnings in warn mode.

        @param runner (GraphPrimitives): graph runner.
        @param facts (Extraction): the one entity or relation about to be written.
        @param before (Extraction | None): its stored state for an update, so only new violations count.
        """
        log_schema_warnings(
            await enforce_schema(
                runner, self.namespace, facts, self._schema, self._schema_mode, cardinality=False, before=before
            )
        )

    def _contradiction_for(
        self, contradiction: ContradictionMode | None, schema: Schema | None
    ) -> tuple[ContradictionMode, dict[str, Any]]:
        """Resolve a per-call contradiction mode against the graph's and collect the schema's max_count limits.

        @param contradiction (ContradictionMode | None): the per-call mode, or None for the graph's.
        @param schema (Schema | None): the schema the write is checked against.
        @return (tuple[ContradictionMode, dict[str, Any]]): the mode and the limits by relation type.
        """
        mode = self._contradiction if contradiction is None else self._contradiction_tier(contradiction)
        return mode, contradiction_caps(schema)

    def _caps(self) -> dict[str, Any]:
        return contradiction_caps(self._schema)

    async def _create_relation(self, contradiction: ContradictionMode | None, **fields: object) -> Relation:
        """Create one relation under the contradiction mode, logging contradiction warnings like schema warnings.

        In strict schema mode a max_count conflict with the stored graph raises ValidationError, unless the mode is
        supersede, which retires the older relation instead, or off, which skips max_count checks.

        @param contradiction (ContradictionMode | None): the per-call mode, or None for the graph's.
        @param fields (object): the create_relation keyword arguments.
        @return (Relation): the created relation.
        """
        await self._ensure_ready()
        mode, caps = self._contradiction_for(contradiction, self._schema)
        judged = mode == "llm"
        if judged:
            mode = "supersede"
        if self._schema_mode == "strict" and mode == "warn":
            mode = "strict"
        found: list[InsertWarning] = []
        given: dict[str, Any] = dict(fields)

        async def create(tx: GraphPrimitives) -> Relation:
            found.clear()
            check = self._schema_check
            judgment = None
            if judged and self._judge_llm is not None:
                planned = await _ops.create_relation(
                    tx, self.namespace, **given, schema_check=check, contradiction=mode, caps=caps, dry_run=True
                )
                judgment = await judge_contradictions(
                    tx, self.namespace, self._judge_llm, [planned], caps, planned.created_at
                )
            rel = await _ops.create_relation(
                tx, self.namespace, **given, schema_check=check, contradiction=mode, caps=caps, warnings=found
            )
            if judgment is not None:
                found.extend(await judgment(rel.created_at))
            return rel

        rel = await self._write(lambda tx, ns: create(tx))
        rel.warnings.extend(found)
        log_schema_warnings(found)
        return rel

    async def _build_extractor(
        self,
        call_instructions: ExtractionInstructions | None,
        call_prompts: ExtractionPrompts | None,
        schema: Schema | None = None,
        source_id: str | None = None,
        chunking: Chunking = "tokens",
        sizes: tuple[int, int] | None = None,
        extraction: object = None,
    ) -> Extractor:
        """Choose the extractor for one insert: custom, then the one of the extraction tier, then the fallback.

        @param call_instructions (ExtractionInstructions | None): per-call extraction instructions.
        @param call_prompts (ExtractionPrompts | None): per-call prompt overrides.
        @param schema (Schema | None): the per-call schema, or None for the graph's.
        @param source_id (str | None): the source id the warnings belong to.
        @param chunking (Chunking): how the LLM extractor splits the text, the same way the source is stored.
        @param sizes (tuple[int, int] | None): the chunk size and overlap from chunk_sizes, or None for the defaults.
        @param extraction (object): the per-call extraction tier, or None for the graph's.
        @return (Extractor): the extractor.
        """
        if self._extractor is not None:
            return self._extractor
        tier, passes = (self._extraction, self._passes) if extraction is None else self._extraction_passes(extraction)
        if tier != "llm":
            from .extraction.basic import NERExtractor, NoExtractor, load_spacy

            if tier == "off":
                return NoExtractor()
            if tier != "regex":
                await load_spacy()
            return NERExtractor(engine=tier or "spacy", logged=self._extraction_logged)
        return LLMExtractor(
            self._llm,
            llm_tasks=passes,
            prompts=self._prompts,
            instructions=self._instructions,
            call_prompts=call_prompts,
            call_instructions=call_instructions,
            schema=schema if schema is not None else self._schema,
            source_id=source_id,
            chunking=chunking,
            sizes=sizes,
            stored=self._stored_names,
        )

    async def _stored_names(self, names: list[str]) -> list[str]:
        """Keep the names a stored entity has as its name or an alias, folded the way a Thing merges into it.

        @param names (list[str]): the names to look up.
        @return (list[str]): the names some stored entity matches.
        """
        found = []
        for name in names:
            try:
                if any(m.score == 1.0 for m in await self.entities.find(name, limit=1)):
                    found.append(name)
            except ValidationError:
                continue
        return found

    async def _lock_source(
        self, tx: GraphPrimitives, source_id: str, guard: Callable[[GraphPrimitives], Awaitable[None]] | None
    ) -> None:
        """Lock a source for the rest of a transaction, then run the guard of the write.

        @param tx (GraphPrimitives): the transaction.
        @param source_id (str): the source id.
        @param guard (Callable[[GraphPrimitives], Awaitable[None]] | None): the check, or None.
        @return (None): nothing; what the guard raises cancels the write.
        """
        await _ops.lock_keys(tx, self.namespace, [source_node_id(source_id)])
        if guard is not None:
            await guard(tx)

    async def _apply_facts(
        self,
        facts: Extraction,
        *,
        source_id: str | None,
        parsed_text: str | None,
        media_type: str | None,
        metadata: dict[str, JsonValue] | None,
        default_event_time: datetime | None,
        warnings: list[InsertWarning] | None = None,
        schema: Schema | None = None,
        schema_mode: SchemaMode | None = None,
        resolver: EntityResolver | ResolverMode | None = None,
        contradiction: ContradictionMode | None = None,
        extracted: bool = False,
        extraction: str | None = None,
        replace_source: bool = False,
        placeholders: bool = False,
        restated: bool = False,
        generated: bool = False,
        chunking: Chunking = "tokens",
        fingerprint: str | None = None,
        held: frozenset[str] | None = None,
        held_titles: frozenset[str] = frozenset(),
        held_facts: Sequence[HeldFact] = (),
        sizes: tuple[int, int] | None = None,
        guard: Callable[[GraphPrimitives], Awaitable[None]] | None = None,
        progress: Callable[[int, int], object] | None = None,
        stopped: bool | None = None,
        waits: bool = False,
    ) -> InsertResult:
        """Validate and write facts, with optional source provenance, in one store transaction.

        @param facts (Extraction): the facts to write.
        @param source_id (str | None): the source to record provenance under, or None.
        @param parsed_text (str | None): the source text, recorded with the source version.
        @param media_type (str | None): the source's media type.
        @param metadata (dict[str, JsonValue] | None): the source version's metadata.
        @param default_event_time (datetime | None): the event time for items that carry none of their own.
        @param warnings (list[InsertWarning] | None): warnings already raised, reported with the result.
        @param schema (Schema | None): the per-call schema, or None for the graph's.
        @param schema_mode (SchemaMode | None): the per-call schema mode, or None for the graph's.
        @param resolver (EntityResolver | ResolverMode | None): the per-call entity resolver, or None for the graph's.
        @param contradiction (ContradictionMode | None): the per-call contradiction mode, or None for the graph's.
        @param extracted (bool): the facts came from extraction, so strict mode drops what is off schema.
        @param extraction (str | None): the extraction tier that ran, named in the result's tiers.
        @param replace_source (bool): retire what earlier versions of the source stated and this one does not.
        @param placeholders (bool): store a placeholder for each entity reference the graph does not hold yet.
        @param restated (bool): set by a writer that restates the whole source, so when the text's version is already
            stored replace_source retires what it no longer yields.
        @param generated (bool): the caller built the facts with canonical ids for this call alone and reads only the
            diff and warnings, so the facts are not copied and the result may leave out the records.
        @param chunking (Chunking): how the source text is split into chunks, "tokens" or "markdown".
        @param fingerprint (str | None): the extraction settings that produced the facts, stored on the source version.
        @param held (frozenset[str] | None): the lowercased names an item dropped from extraction named, whose facts an
            incomplete version keeps; None keeps every fact of an incomplete version.
        @param held_titles (frozenset[str]): the lowercased titles of the decisions dropped for their actor's name,
            whose stored decisions an incomplete version keeps too.
        @param held_facts (Sequence[HeldFact]): the extracted facts whose quote failed the check, reported with the
            result; what older versions stated between the same entities is not retired.
        @param sizes (tuple[int, int] | None): the chunk size and overlap from chunk_sizes, or None for the defaults.
        @param guard (Callable[[GraphPrimitives], Awaitable[None]] | None): run in the transaction before
            replace_source replaces anything; what it raises cancels the write.
        @param progress (Callable[[int, int], object] | None): called with the facts written so far and the total after
            each kind of fact is written.
        @param stopped (bool | None): given by code.index, whether an earlier run stopped while writing this source.
            None reads it from the stored versions when replace_source is set. A replacing version is marked unfinished
            while written, and its evidence goes out before the facts, so the next write finds what a stopped one left,
            retires what the source no longer states, and counts again. A text saved without its facts gets no mark, as
            its build clears one.
        @param waits (bool): the text is saved without its facts, which a later build writes.
        @return (InsertResult): the insert result.
        """
        await self._ensure_ready()
        ns = self.namespace
        warnings = list(warnings or [])
        active_schema = schema if schema is not None else self._schema
        mode = schema_mode if schema_mode is not None else self._schema_mode
        require_schema_mode(mode)
        require_schema_for_mode(mode, active_schema)
        resolver_tier, active_resolver = (
            (self._resolver_tier, self._resolver) if resolver is None else self._resolver_for(resolver)
        )
        conflicts, caps = self._contradiction_for(contradiction, active_schema)
        judged = conflicts == "llm"
        if judged:
            conflicts = "supersede"
        used = {"resolution": resolver_tier, "contradiction": "llm" if judged else conflicts}
        if extraction is not None:
            used = {"extraction": extraction, **used}

        async def _apply(tx: GraphPrimitives) -> InsertResult:
            created_at = now()
            _ops._require_datetime("event_time", default_event_time)
            if replace_source and source_id is not None:
                await self._lock_source(tx, source_id, guard)
            missing: list[str] | None = [] if placeholders else None
            canonical = await _ops.validate_facts(
                tx,
                ns,
                facts,
                rewrite=partial(canonicalize_stored_types, tx, ns, schema=active_schema),
                placeholders=missing,
                owned=generated,
            )
            canonical, outdated, start = await _ops.keep_newer(tx, ns, canonical, default_event_time, caps)
            resolution = None
            if active_resolver is not None:
                stamped = _ops.dated(canonical, start)
                resolution = await plan_resolution(tx, ns, stamped, active_resolver, active_schema, created_at)
            resolved = resolution.facts if resolution is not None else canonical
            dropped: list[InsertWarning] = []
            if extracted and mode == "strict":
                resolved, dropped = await drop_off_schema(tx, ns, resolved, active_schema)
                if resolution is not None and dropped:
                    resolution = trim_resolution(resolution, resolved)
            max_count = mode == "strict" and conflicts != "off"
            checked = await enforce_schema(tx, ns, resolved, active_schema, mode, max_count=max_count, upsert=True)
            found = [*outdated, *([] if extracted else _ops.folded_warnings(canonical))]
            if mode == "strict" and conflicts == "warn":
                await _ops.require_max_count(tx, ns, caps, resolved.relations, start, created_at)
            await _ops.require_relation_identities(tx, ns, resolved.relations)
            await _ops.require_preference_identities(tx, ns, resolved.preferences)
            replaced = source_id if replace_source else None
            prior = await _ops.source_targets(tx, ns, replaced) if replaced else set()
            left = await _recount_stopped(tx, ns, replaced, prior, stopped)
            plain = restated and fingerprint is None and not (judged or caps or (resolution and resolution.changed))
            fresh = plain and not prior and await _ops.first_statement(tx, ns, replaced, resolved, warnings)
            returned = (
                set() if fresh else await _ops.returned_targets(tx, ns, replaced, () if left else prior, resolved)
            )
            added_to = None if replace_source else source_id
            returned |= await _resaved_targets(tx, ns, added_to, parsed_text, sizes, facts, resolved)
            tracked = left is not None and not waits
            judgment = None
            if judged and self._judge_llm is not None:
                planned = await _ops.upsert_relations(
                    tx,
                    ns,
                    [(rel, []) for rel in resolved.relations],
                    default_event_time=start,
                    created_at=created_at,
                    contradiction=conflicts,
                    caps=caps,
                    returned=returned,
                    dry_run=True,
                )
                judgment = await judge_contradictions(
                    tx,
                    ns,
                    self._judge_llm,
                    planned,
                    caps,
                    created_at,
                    {ent.id or entity_id(ent.type, ent.name): ent.name for ent in resolved.entities},
                )
            report = partial(
                _report, progress, (resolved.entities, resolved.relations, resolved.preferences, resolved.decisions)
            )
            source_version = recorded = None
            base_evidence = []
            had = [] if fresh or source_id is None else await _ops.current_versions(tx, ns, source_id)
            before = version = None
            if source_id is not None:
                version = await insert_version(tx, ns, source_id, parsed_text, sizes, facts, replace_source)
                before = await tx.get_node(ns, L_SOURCE_VERSION, version)
            restates = restated and before is not None

            incomplete = any(w.code == "extraction_partial_failure" and w.chunk_id is not None for w in warnings)
            completes = not (incomplete or waits) and before is not None and _ops.failed_in_part(before)
            if source_id is not None:
                source_version, base_evidence, recorded = await record_source(
                    tx,
                    ns,
                    source_id=source_id,
                    parsed_text=parsed_text or "",
                    media_type=media_type or "application/octet-stream",
                    metadata=metadata,
                    created_at=created_at,
                    event_time=default_event_time,
                    chunking=chunking,
                    incomplete=incomplete,
                    sizes=sizes,
                    version=version,
                    unfinished=tracked,
                    waits=waits,
                    code_index=stopped is not None,
                )

            await _ops.preserve_entity_writes(
                tx,
                ns,
                [
                    (
                        ent.id or entity_id(ent.type, ent.name),
                        {
                            "aliases": [*ent.aliases, ent.name],
                            "properties": ent.properties,
                            "external_ids": ent.external_ids,
                        },
                    )
                    for ent in canonical.entities
                ],
            )
            stating = list(base_evidence) or [_ops.HAND]
            entities = await _ops.upsert_entities(
                tx,
                ns,
                list(resolved.entities),
                evidence=stating,
                created_at=created_at,
                schema_types=frozenset(t.name for t in active_schema.entities) if active_schema is not None else (),
                via=None
                if resolution is None
                else {eid: [list(s)] * len(stating) for eid, s in resolution.entity_via.items()},
                values=None
                if resolution is None
                else {eid: [said] * len(stating) for eid, said in resolution.entity_stated.items()},
                marks=await candidate_marks(tx, ns, resolution) if resolution and source_id is not None else None,
                sourced=source_id is not None,
                first=fresh and generated,
                evidence_first=tracked,
                exported_at=facts.exported_at,
            )
            report(0)
            if missing:
                found.extend(map(_ops.placeholder_warning, await _ops.upsert_placeholders(tx, ns, missing, created_at)))
            items = [
                (
                    rel,
                    _ops.relation_evidence(
                        rel.evidence, base_evidence, source_id=source_id, source_version=source_version
                    )
                    or [_ops.HAND],
                )
                for rel in resolved.relations
            ]
            relations = await _ops.upsert_relations(
                tx,
                ns,
                items,
                default_event_time=start,
                created_at=created_at,
                contradiction=conflicts,
                caps=caps,
                warnings=found,
                via=None if resolution is None else [[resolution.statements(rel)] * len(ev) for rel, ev in items],
                returned=returned,
                unfinished=prior,
                first=fresh and generated,
                evidence_first=tracked,
            )
            if judgment is not None:
                found.extend(await judgment(created_at))
            report(1)

            values = _ops.stated_facts(resolved.preferences, resolved.decisions)
            by_hand = await _ops.hand_facts(tx, ns, values, base_evidence)
            preferences = await _ops.upsert_preferences(
                tx,
                ns,
                list(resolved.preferences),
                default_event_time=start,
                created_at=created_at,
                warnings=found,
                returned=returned,
                source_id=source_id,
            )
            preferences = await revise_restated(tx, ns, source_id, preferences, created_at)
            report(2)

            decisions = []
            originals = _before_merges(resolution)
            earlier: dict[str, tuple[DecisionTrace | None, bool]] = {}
            taken: dict[str, dict[str, Any]] = {}
            refused: set[str] = set()
            for given_dec in resolved.decisions:
                tid = given_dec.id or decision_id(given_dec.actor_entity, given_dec.title)
                await tx.lock_node(ns, L_TRACE, tid)
                dec, notes = await _over_stored(
                    tx,
                    ns,
                    tid,
                    given_dec,
                    source_id,
                    default_event_time,
                    created_at,
                    originals.get(_decision_key(tid, given_dec)),
                    facts.exported_at,
                    self._adds_only,
                    earlier,
                    refused,
                )
                taken.setdefault(tid, {}).update(_ops.taken_values(given_dec, dec))
                found.extend(notes)
                decisions.append(
                    await _ops.upsert_trace(
                        tx,
                        ns,
                        tid=tid,
                        title=dec.title,
                        step_rel_ids=list(dec.steps),
                        actor_entity=dec.actor_entity,
                        summary=dec.summary,
                        rationale=dec.rationale,
                        outcome_entity=dec.outcome_entity,
                        alternative_entities=list(dec.alternative_entities),
                        status=dec.status,
                        event_time=dec.event_time,
                        created_at=created_at,
                    )
                )

            report(3)
            stated = {*(p.id for p in preferences), *(d.id for d in decisions)}
            since = {p.id: p.created_at for p in preferences} | {d.id: d.updated_at for d in decisions}
            await _ops.write_hand_facts(tx, ns, by_hand, stated)
            through = _merged_refs(resolution, refused)
            given = {t: _ops._said(v, created_at, since.get(t), through.get(t)) for t, v in {**values, **taken}.items()}
            await _ops.record_evidence(tx, ns, stated, base_evidence, created_at, given)

            merges = []
            if resolution is not None:
                note_decision_evidence(resolution, stated, stating)
                merges = await save_merges(
                    tx,
                    ns,
                    resolution,
                    source_id=source_id,
                    source_version=source_version,
                    evidence=base_evidence,
                    created_at=created_at,
                )
            diff = None
            withheld = False
            completes = completes and (replace_source or source_version in had)
            if (replace_source or completes) and source_id is not None and source_version is not None:
                if not replace_source:
                    prior = await _ops.source_targets(tx, ns, source_id, only=source_version)
                produced = _ops.relation_ids(resolved.relations)
                at = aware(default_event_time or created_at)
                stale = prior - produced - stated
                if stale and not replace_source and self._adds_only:
                    withheld = bool(stale - (await _ops._nodes_by_id(tx, ns, L_ENTITY, sorted(stale))).keys())
                kept = (
                    await _ops.held_targets(tx, ns, prior, [held], titles=held_titles)
                    if incomplete and held is not None
                    else set()
                )
                kept |= await _ops.restated_by_held(tx, ns, prior, held_facts)
                spared = kept
                kept = await _ops.keep_held(tx, ns, source_id, source_version, kept, stale, base_evidence, created_at)
                retired, notes, marks, counted = (
                    ([], [], [], _ops.SourceCounts({}, {}))
                    if fresh or withheld or (incomplete and held is None)
                    else await _ops.replace_source(
                        tx,
                        ns,
                        source_id,
                        source_version,
                        stale - kept,
                        at,
                        created_at,
                        restates or completes,
                        source_version in had,
                    )
                )
                found[:] = [*await _ops.recheck_value_changes(tx, ns, preferences, found), *notes]
                if conflicts == "supersede" and retired:
                    relations = await _ops.restore_stated(
                        tx, ns, source_id, retired, relations, caps, created_at, dict(marks)
                    )
                retried = completes and not withheld and not (incomplete and held is None)
                loose = stale - kept - {e.id for e in entities} if retried else set()
                await _ops.drop_stand_ins(tx, ns, source_id, loose, _FALLBACK_TYPE)
                if replace_source:
                    touched = [] if fresh else [*prior, *(e.id for e in entities)]
                    trimmed = await _ops.drop_withdrawn_aliases(tx, ns, touched, created_at, marks, spared)
                    entities = [trimmed.get(e.id, e) for e in entities]
                    if marks:
                        changed, notes = await _ops.withdraw_values(tx, ns, source_id, marks, created_at)
                        entities = [changed.get(e.id, e) for e in entities]
                        relations = [changed.get(r.id, r) for r in relations]
                        found.extend(notes)
                        await tx.upsert_nodes(ns, L_SOURCE_VERSION, marks)
                    await _ops.keep_witnesses(tx, ns, counted, marks)
                    closed = dict(marks).get(source_version)
                    await _ops.refresh_revived_counts(tx, ns, closed, relations, entities)
                    diff = SourceDiff(kept=sorted(produced & prior), added=sorted(produced - prior), retired=retired)

            if not replace_source and source_id is not None and source_version is not None:
                await _ops.revive_version(
                    tx, ns, source_id, source_version, aware(default_event_time or created_at), created_at
                )

            await _ops.refresh_revived_counts(tx, ns, before, relations, entities)
            left = "off" if conflicts == "off" else "warn"
            bridged = (
                []
                if resolution is None
                else await merge_bridges(tx, ns, resolution.bridges, active_schema, source_id, left, caps)
            )
            if source_id is not None and source_version is not None:
                fields = version_fields(metadata, default_event_time)
                part = incomplete or withheld
                await link_version(tx, ns, source_id, source_version, fingerprint, part, fields, waits, recorded)
            _log.debug(
                "inserted %d entities, %d relations, %d preferences, %d decisions (source=%s)",
                len(resolved.entities),
                len(resolved.relations),
                len(preferences),
                len(decisions),
                source_id,
            )
            result = InsertResult(
                source_id=source_id,
                source_version=source_version,
                created_at=created_at,
                entities=_ops.unique_by_id(entities),
                relations=_ops.unique_by_id(relations),
                preferences=_ops.unique_by_id(preferences),
                decisions=_ops.unique_by_id(decisions),
                warnings=[
                    w if w.source_id is not None else w.model_copy(update={"source_id": source_id})
                    for w in (
                        *warnings,
                        *dropped,
                        *checked,
                        *merge_warnings([rec for rec in merges if rec.created_at == created_at]),
                        *(resolution.warnings if resolution is not None else []),
                        *found,
                    )
                ],
                held=list(held_facts),
                merges=merges,
                tiers=used,
                source_diff=diff,
            )
            return _ops.insert_outcomes(fold_bridges(result, bridged), had, created_at)

        return await self._in_tx(_apply)
