from __future__ import annotations

import logging
from datetime import date, datetime, timezone
from functools import partial
from typing import Any, Literal, cast

from typing_extensions import Unpack

from .. import _maintenance as _m
from .. import _ops, resolution
from .. import ids as _ids
from .._execution import _running, _store_call
from .._serde import aware, json_iso, to_iso
from .._serde import now as _now
from .._tracing import trace_methods
from .._unicode import lower
from ..errors import DECAY_HINT, ValidationError
from ..ids import normalize_rel_type
from ..models import (
    DecayResult,
    DedupeGroup,
    DedupeResult,
    DeleteResult,
    DuplicateEntityGroup,
    Entity,
    EntityLabel,
    InsertWarning,
    MigrateAttributesResult,
    PruneCriterion,
    PrunedEntity,
    PrunedRelation,
    PruneResult,
    Relation,
    RelationLabel,
    RenameTypeResult,
    _NoOptions,
    check_options,
    did_you_mean,
    suggest_key,
)
from ..schema import _relation_index, canonical_entity_type, canonical_relation_type, relation_type_forms
from ._common import Resource

__all__ = ["Maintenance"]

_log = logging.getLogger(__name__)
_UNSCORED = f"no items have a relevance score yet; {DECAY_HINT}"
_SURVIVOR_RULE = (
    "each group keeps its lowest relation id as the survivor and only the survivor's version history; "
    "every version of each duplicate is deleted (versions_lost)"
)


def check_prune(
    *,
    min_relevance: float | None = None,
    older_than: date | str | None = None,
    types: list[str] | None = None,
    relation_types: list[str] | None = None,
    orphaned: bool = False,
    retired_before: date | str | None = None,
    include_certified: bool = False,
    max_delete: int | None = None,
    dry_run: bool = True,
) -> tuple[datetime | None, datetime | None, bool]:
    """Validate the arguments of a prune, before it reads the graph or a schedule starts running it.

    @param min_relevance (float | None): as for Maintenance.prune, like every other parameter.
    @param older_than (date | str | None): a time at most one minute ahead.
    @param types (list[str] | None): entity types.
    @param relation_types (list[str] | None): relation types.
    @param orphaned (bool): match orphans.
    @param retired_before (date | str | None): a time at most one minute ahead.
    @param include_certified (bool): match certified relations.
    @param max_delete (int | None): a bound of at least 0.
    @param dry_run (bool): plan only.
    @return (tuple[datetime | None, datetime | None, bool]): the older_than and retired_before times, and whether a
        criterion other than retired_before is set.
    """
    if min_relevance is not None:
        _m.require_number("min_relevance", min_relevance, upper=1)
    older_than = _ops.parse_time(older_than, "older_than")
    cutoff = None if older_than is None else aware(older_than)
    if cutoff is not None:
        _ops.require_not_future("older_than", cutoff, "prune removes items older than")
    retired_before = _ops.parse_time(retired_before, "retired_before")
    before = None if retired_before is None else aware(retired_before)
    if before is not None:
        _ops.require_not_future("retired_before", before, "prune removes versions retired before")
    for name, value in (("types", types), ("relation_types", relation_types)):
        if value is not None:
            _ops._require_list(name, value)
    _ops._require_bool("orphaned", orphaned)
    _ops._require_bool("include_certified", include_certified)
    _ops._require_bool("dry_run", dry_run)
    if max_delete is not None:
        _ops._require_int("max_delete", max_delete)
        if max_delete < 0:
            raise ValidationError(f"max_delete must be >= 0, got {_ids.number_text(max_delete)}", field="max_delete")
    current = min_relevance is not None or older_than is not None or orphaned
    if not current and before is None:
        raise ValidationError(
            "prune needs min_relevance, older_than, orphaned, or retired_before; "
            "types and relation_types only narrow them"
        )
    return cutoff, before, current


async def _unstored_type(
    runner: Any, ns: str, kind: str, asked: str, wanted: str, key: Any = str
) -> list[InsertWarning]:
    """Warn that no stored entity or relation has a type, naming the closest stored type when one is close.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @param kind (str): "entity" or "relation".
    @param asked (str): the type the caller named, for the message.
    @param wanted (str): the asked type in the form stored types are compared in.
    @param key (Any): maps a stored type to that form.
    @return (list[InsertWarning]): a type_not_stored warning, or none when a stored item has the type.
    """
    scan = _m.scan_entities if kind == "entity" else _m.scan_relations
    held = {key(item.type): item.type for item in await scan(runner, ns)}
    if wanted in held:
        return []
    close = suggest_key(wanted, sorted(held))
    message = f"no stored {kind} has type {asked!r}{did_you_mean(close and held[close])}"
    return [InsertWarning(code="type_not_stored", message=message)]


def _plan_relation(relation: Relation) -> RelationLabel:
    """The endpoints and type of a relation, as a plan lists them.

    @param relation (Relation): the relation version.
    @return (RelationLabel): its endpoints and type.
    """
    return RelationLabel(from_entity=relation.from_entity, type=relation.type, to_entity=relation.to_entity)


class Maintenance(Resource):
    @_running
    async def decay(
        self,
        *,
        half_life_days: float = 30,
        now: date | str | None = None,
        dry_run: bool = True,
        **options: Unpack[_NoOptions],
    ) -> DecayResult:
        """Score every entity and current relation by recency and frequency and store it as relevance.

        relevance = recency * (1 + frequency) / 2, rounded to six decimals, where
        recency = 0.5 ** (age_days / half_life_days) from the latest of created_at, updated_at, and
        event_time, and frequency = n / (n + 1) with n = source_count, plus degree (current relations
        touching it) for an entity. With dry_run=False, scores are written in place with relevance_at,
        without a new version and without touching user properties. Nothing is deleted; rerunning with
        the same now writes nothing.

        @param half_life_days (float): the days after which recency halves.
        @param now (date | str | None): the reference time, or None for the current time; at most one minute ahead.
        @param dry_run (bool): compute the scores without writing them; True by default.
        @return (DecayResult): the score per entity and relation id and how many were written.
        """
        check_options("maintenance.decay", options, ["half_life_days", "now", "dry_run"])
        _m.require_number("half_life_days", half_life_days, positive=True)
        now = _ops.parse_time(now, "now")
        _ops._require_bool("dry_run", dry_run)
        at = aware(now).astimezone(timezone.utc) if now is not None else _now()
        _ops.require_not_future("now", at, "decay scores items as of")
        ns = self._c.namespace
        reader = await self._c._reader()
        relations = await _m.scan_relations(reader, ns)
        degree: dict[str, int] = {}
        for rel in relations:
            for eid in {rel.from_entity, rel.to_entity}:
                degree[eid] = degree.get(eid, 0) + 1
        rel_scores = {
            r.id: _m.relevance_score((r.created_at, r.event_time), at, half_life_days, r.source_count)
            for r in relations
        }
        entities = await _m.scan_entities(reader, ns)
        ent_scores = {
            e.id: _m.relevance_score(
                (e.created_at, e.updated_at), at, half_life_days, e.source_count + degree.get(e.id, 0)
            )
            for e in entities
        }
        result = DecayResult(
            dry_run=dry_run,
            half_life_days=half_life_days,
            now=at,
            entities=ent_scores,
            relations=rel_scores,
            entity_details={e.id: EntityLabel(type=e.type, name=e.name) for e in entities},
            relation_details={r.id: _plan_relation(r) for r in relations},
        )
        if dry_run:
            return result
        stamp = to_iso(at)
        stale_entities = [e.id for e in entities if (e.relevance, to_iso(e.relevance_at)) != (ent_scores[e.id], stamp)]
        stale_relations = [r for r in relations if (r.relevance, to_iso(r.relevance_at)) != (rel_scores[r.id], stamp)]
        for batch in _ops._batches(stale_entities):
            scores = {eid: ent_scores[eid] for eid in batch}
            result.updated_entities += await self._c._write(_m.write_entity_relevance, scores, at)
        for batch in _ops._batches(stale_relations):
            scores = {r.id: rel_scores[r.id] for r in batch}
            result.updated_relations += await self._c._write(_m.write_relation_relevance, batch, scores, at)
        _log.info(
            "scored relevance on %d entities and %d relations in namespace %r",
            result.updated_entities,
            result.updated_relations,
            ns,
        )
        return result

    @_running
    async def prune(
        self,
        *,
        min_relevance: float | None = None,
        older_than: date | str | None = None,
        types: list[str] | None = None,
        relation_types: list[str] | None = None,
        orphaned: bool = False,
        retired_before: date | str | None = None,
        include_certified: bool = False,
        max_delete: int | None = None,
        dry_run: bool = True,
        **options: Unpack[_NoOptions],
    ) -> PruneResult:
        """Remove entities and current relations that are below a relevance, older than a time, or orphaned.

        Every given criterion among min_relevance, older_than, and orphaned must hold. orphaned matches entities that no
        current relation, current preference, decision, live merge record, or evidence record references, and no
        relation directly. retired_before also compacts history on its own: a relation a contradiction retired before
        that time is deleted with every version, and every other relation loses each older version whose successor was
        written and took effect before it, keeping its newest version. With orphaned and retired_before, a relation
        version retired at or after that time keeps both its endpoints, so an orphan prune never takes history the
        compaction keeps. An item never scored by decay, or written since decay last scored it (an entity updated or a
        relation version created after its relevance_at), never matches min_relevance, and with min_relevance a current
        relation like that keeps both its endpoints, so a fact added since decay never goes with an entity decay scored
        low. With
        older_than, a relation version, current or retired, whose latest timestamp is not before it keeps both its
        endpoints, so a newer relation is never removed through an old entity; this covers relations only, and newer
        preferences and decisions still go with their old entities. types narrows the entities to these entity types
        and relation_types the relations to these relation types; neither is a criterion on its own. Given only one of
        them, the other kind is not matched directly, so types alone removes no relation except those of a removed
        entity, and relation_types alone removes no entity. Removal goes through the normal deletes, so a removed
        entity takes its relations, evidence, preferences, and decisions with it; those cascaded relations, current or
        retired, are listed too. Without retired_before only current relations are matched: a relation a contradiction
        invalidated stays as history unless its entity is removed. Removal runs in batches of up to 1000 ids per
        transaction. A certified relation, and each entity it connects, is kept and listed in certified unless
        include_certified is set. merge_ids lists the live merge records a removed entity takes with it, whose unmerge
        is then lost. With max_delete, an applied prune whose plan removes more entities and relations than that fails
        with delete_limit before it deletes anything; it counts the planned entities and relations, not cascaded
        preference versions, decisions, or evidence. A relation version that takes effect or is retired later than now
        is never removed and keeps both its endpoints, so a scheduled relation and the one it displaces stay; such a
        preference version keeps its subject, value, and about entities. A relation a decision uses as a step is never
        removed directly or by retired_before and is listed in decision_steps, so a prune deletes a decision only with
        an entity it removes.

        @param min_relevance (float | None): remove items whose relevance is below this.
        @param older_than (date | str | None): remove items whose latest timestamp is before this; at most one
            minute ahead.
        @param types (list[str] | None): only consider entities of these types, not their subtypes,
            ignoring letter case; with a schema, an alias matches its type.
        @param relation_types (list[str] | None): only consider relations of these types.
        @param orphaned (bool): remove only entities nothing references.
        @param retired_before (date | str | None): remove relation versions retired before this; at most one
            minute ahead.
        @param include_certified (bool): also remove certified relations and the entities they connect.
        @param max_delete (int | None): the most entities and relations an applied prune may remove, at least 0, or
            None for no bound.
        @param dry_run (bool): list what would be removed without removing it; True by default.
        @return (PruneResult): the entity and relation ids removed, or that would be, the certified relations kept,
            the relations kept as decision steps, how many versions each trimmed relation loses, the merge records
            lost, and delete counts (no deleted block on a dry run); with min_relevance and nothing scored yet, a note
            says to run decay first.
        """
        check_options(
            "maintenance.prune",
            options,
            [
                "min_relevance",
                "older_than",
                "types",
                "relation_types",
                "orphaned",
                "retired_before",
                "include_certified",
                "max_delete",
                "dry_run",
            ],
        )
        cutoff, before, current = check_prune(
            min_relevance=min_relevance,
            older_than=older_than,
            types=types,
            relation_types=relation_types,
            orphaned=orphaned,
            retired_before=retired_before,
            include_certified=include_certified,
            max_delete=max_delete,
            dry_run=dry_run,
        )
        narrowed = types is not None or relation_types is not None
        await self._c._ensure_ready()
        type_key = partial(_ops.entity_type_key, canonical=partial(canonical_entity_type, schema=self._c.schema))
        entity_types = {type_key(t) for t in types or ()} if narrowed else None
        rel_types = (
            {form for t in relation_types or () for form in relation_type_forms(t, self._c.schema)}
            if narrowed
            else None
        )

        def matches(relevance: float | None, stamps: tuple, kind: str, allowed: set[str] | None) -> bool:
            if not current or (allowed is not None and kind not in allowed):
                return False
            if min_relevance is not None and (relevance is None or relevance >= min_relevance):
                return False
            return cutoff is None or _m.epoch_ms(_m.latest(stamps)) < _m.epoch_ms(cutoff)

        def entity_matches(e: Entity) -> bool:
            return matches(_m.fresh_relevance(e), (e.created_at, e.updated_at), type_key(e.type), entity_types)

        at = _now()

        def relation_matches(r: Relation) -> bool:
            stamps = (r.created_at, r.event_time)
            fresh = _m.fresh_relevance(r)
            return not orphaned and not _ops.pending(r, at) and matches(fresh, stamps, r.type, rel_types)

        def holds(r: Relation) -> bool:
            if _ops.pending(r, at):
                return True
            if min_relevance is not None and r.is_current and _m.fresh_relevance(r) is None:
                return True
            if cutoff is not None and _m.epoch_ms(_m.latest((r.created_at, r.event_time))) >= _m.epoch_ms(cutoff):
                return True
            ended = r.invalidated_known_at or r.invalidated_at
            return orphaned and before is not None and ended is not None and _m.epoch_ms(ended) >= _m.epoch_ms(before)

        ns = self._c.namespace
        reader = await self._c._reader()
        relations = await _m.scan_relations(reader, ns)
        entities = await _m.scan_entities(reader, ns)
        used = await _m.referenced_entities(reader, ns, relations) if orphaned else set()
        hit = {e.id for e in entities if e.id not in used and entity_matches(e)}
        hit_rels = {r.id for r in relations if relation_matches(r)}
        certified = [] if include_certified else [r for r in relations if r.certified_at is not None]
        kept = {r.id for r in certified}
        touching = await _m.versions_touching(reader, ns, sorted(hit))
        holding = [*certified, *filter(holds, touching)]
        held = await _m.scheduled_stance_entities(reader, ns, at)
        doomed = sorted(hit - held - {eid for r in holding for eid in (r.from_entity, r.to_entity)})
        gone = set(doomed)
        cascaded = _m.taken_by(touching, doomed)
        candidates = hit_rels - cascaded - kept
        stepped = await _m.stepped_relations(reader, ns, list(candidates))
        candidates -= stepped
        direct = sorted(r.id for r in relations if r.id in candidates)
        merges = await _m.scan_live_merges(reader, ns)
        result = PruneResult(
            dry_run=dry_run,
            entity_ids=doomed,
            relation_ids=sorted(cascaded | set(direct)),
            certified=sorted(r.id for r in certified if r.id in hit_rels or r.from_entity in hit or r.to_entity in hit),
            decision_steps=sorted(stepped),
            merge_ids=[m["id"] for m in merges if gone & {m["survivor_id"], m["absorbed_id"]}],
        )
        history: dict[str, list[dict]] = {}
        whole: list[str] = []
        if before is not None:
            skip = cascaded | set(direct)
            history = {
                rid: edges
                for rid, edges in (await _m.scan_history(reader, ns)).items()
                if rid not in skip
                and not gone & {edges[0]["from_id"], edges[0]["to_id"]}
                and (rel_types is None or edges[0]["type"] in rel_types)
            }
            whole, kept_history, trimmed = _m.plan_history(history, before, include_certified)
            steps = await _m.stepped_relations(reader, ns, whole)
            whole = [rid for rid in whole if rid not in steps]
            result.relation_ids = sorted({*result.relation_ids, *whole})
            result.certified = sorted({*result.certified, *kept_history})
            result.decision_steps = sorted({*result.decision_steps, *steps})
            result.retired_versions = {rid: len(history[rid]) - len(edges) for rid, edges in trimmed.items()}
            history = {rid: history[rid] for rid in sorted({*whole, *kept_history, *trimmed})}
        if min_relevance is not None and all(item.relevance is None for item in (*entities, *relations)):
            result.note = _UNSCORED
        named = {e.id: e for e in entities}
        ends = {r.id: _plan_relation(r) for r in (*relations, *touching)}
        ends.update({rid: _plan_relation(_ops._relation_of(edges[0])) for rid, edges in history.items()})
        given = (
            ("min_relevance", min_relevance is not None),
            ("older_than", cutoff is not None),
            ("orphaned", orphaned),
        )
        criteria = cast(list[PruneCriterion], [name for name, on in given if on])
        reasons = {**dict.fromkeys(direct, criteria), **dict.fromkeys(whole, ["retired_before"])}

        def describe() -> PruneResult:
            result.entity_details = {
                eid: PrunedEntity(type=named[eid].type, name=named[eid].name, matched=criteria)
                for eid in result.entity_ids
                if eid in named
            }
            result.relation_details = {
                rid: PrunedRelation(**dict(ends[rid]), matched=reasons.get(rid, ["endpoint"]))
                for rid in result.relation_ids
                if rid in ends
            }
            return result

        if dry_run:
            return describe()
        planned = len(result.entity_ids) + len(result.relation_ids)
        if max_delete is not None and planned > max_delete:
            raise ValidationError(
                f"prune would delete {len(result.entity_ids)} entities and {len(result.relation_ids)} relations in "
                f"namespace {ns!r}, {planned} in all, more than max_delete {int(max_delete)}; nothing was deleted",
                code="delete_limit",
                field="max_delete",
            )
        counts = dict(_ops._NO_DELETES)
        removed: list[str] = []
        taken: set[str] = set()
        merged: set[str] = set()
        kept_now = set(result.certified)
        stepped_now = set(result.decision_steps)
        retired: dict[str, int] = {}
        for op, ids, still in (
            (partial(_m.prune_entities, orphaned=orphaned, holds=holds, at=at), doomed, entity_matches),
            (_m.prune_relations, direct, relation_matches),
        ):
            for batch in _ops._batches(ids):
                done = await self._c._write(op, batch, still, include_certified, self._c._caps())
                _m.add_counts(counts, done.counts)
                removed += done.entity_ids
                taken.update(done.relation_ids)
                merged.update(done.merge_ids)
                kept_now.update(done.certified)
                stepped_now.update(done.decision_steps)
        for batch in _ops._batches(list(history)):
            done, lost = await self._c._write(_m.compact_history, batch, before, include_certified, self._c._caps())
            _m.add_counts(counts, done.counts)
            taken.update(done.relation_ids)
            kept_now.update(done.certified)
            stepped_now.update(done.decision_steps)
            retired.update(lost)
        result.entity_ids = sorted(removed)
        result.relation_ids = sorted(taken)
        result.certified = sorted(kept_now)
        result.decision_steps = sorted(stepped_now)
        result.merge_ids = sorted(merged)
        result.retired_versions = dict(sorted(retired.items()))
        result.deleted = DeleteResult(**counts)
        _log.info(
            "pruned %d entities and %d relations in namespace %r (min_relevance=%s, older_than=%s, types=%s, "
            "relation_types=%s, orphaned=%s, retired_before=%s)",
            len(result.entity_ids),
            len(result.relation_ids),
            ns,
            min_relevance,
            json_iso(cutoff),
            types,
            relation_types,
            orphaned,
            json_iso(before),
        )
        return describe()

    @_running
    async def dedupe_relations(self, *, dry_run: bool = True, **options: Unpack[_NoOptions]) -> DedupeResult:
        """Collapse parallel current relations with the same endpoints and type but different ids into one.

        The survivor of each group is the lowest id, whichever is newer, and only its version history is
        kept: every version of each duplicate is deleted, and the plan lists how many per duplicate in
        versions_lost (the result's note states the rule). Properties are unioned: the survivor wins a
        conflict, then each duplicate in id order, and every key a duplicate loses is reported in the group's
        conflicts. The survivor takes the earliest event_time of the group, the duplicates' evidence moves
        onto it (recounting its distinct sources), decisions that used a duplicate as a step are repointed
        to it, and the duplicates are then deleted. Relations a contradiction invalidated are never grouped. A group
        holding a certified relation is listed in certified and left alone, since merging would change or delete
        what a person verified; uncertify it to merge.

        @param dry_run (bool): list the groups without merging them; True by default.
        @return (DedupeResult): each group's survivor, duplicates, conflicting keys, and versions lost per
            duplicate, the groups left alone as certified, the survivor rule, and delete counts (no deleted block on a
            dry run).
        """
        check_options("maintenance.dedupeRelations", options, ["dry_run"])
        _ops._require_bool("dry_run", dry_run)
        ns = self._c.namespace
        reader = await self._c._reader()
        groups: dict[tuple[str, str, str], list[Relation]] = {}
        for rel in await _m.scan_relations(reader, ns):
            groups.setdefault((rel.from_entity, rel.type, rel.to_entity), []).append(rel)
        plan = []
        held = []
        for (f, t, to), rels in sorted(groups.items()):
            if len(rels) < 2:
                continue
            survivor, *duplicates = sorted(rels, key=lambda r: r.id)
            _, conflicts = _m.fold_properties(survivor, duplicates)
            (held if any(r.certified_at is not None for r in rels) else plan).append(
                DedupeGroup(
                    from_entity=f,
                    type=t,
                    to_entity=to,
                    survivor=survivor.id,
                    duplicates=[r.id for r in duplicates],
                    conflicts=conflicts,
                    versions_lost={
                        r.id: len(await _ops.list_relation_versions(reader, ns, r.id, newest_first=False))
                        for r in duplicates
                    },
                )
            )
        result = DedupeResult(dry_run=dry_run, groups=plan, certified=held, note=_SURVIVOR_RULE if plan else None)
        if dry_run:
            return result
        counts = dict(_ops._NO_DELETES)
        merged = []
        for group in plan:
            ends = (group.from_entity, group.type, group.to_entity)
            done, now_certified, folded = await self._c._write(
                _m.merge_relations, group.survivor, group.duplicates, ends
            )
            _m.add_counts(counts, done)
            if now_certified:
                held.append(group)
            elif folded is not None:
                merged.append(folded)
        result.groups = merged
        result.certified = sorted(held, key=lambda g: (g.from_entity, g.type, g.to_entity))
        result.note = _SURVIVOR_RULE if merged else None
        result.deleted = DeleteResult(**counts)
        _log.info(
            "deduplicated %d relation groups in namespace %r, removing %d duplicates",
            len(merged),
            ns,
            sum(len(g.duplicates) for g in merged),
        )
        return result

    @_store_call
    async def duplicate_entities(
        self,
        *,
        type: str | None = None,
        threshold: float = 0.92,
        limit: int = 100,
        max_comparisons: int | None = None,
        **options: Unpack[_NoOptions],
    ) -> list[DuplicateEntityGroup]:
        """List groups of stored entities the default resolver would merge, without changing anything.

        A pair is reported when its types are compatible and DefaultResolver(fuzzy=True, threshold=threshold) would
        merge them: a shared external id, a folded name or alias match, or a similar name that distinct_names keeps
        together. A group is a connected set of pairs with the confidence and reason of its strongest pair. The
        similarity pass skips same-type pairs that cannot reach the threshold, but its worst case grows with the
        square of the largest type's size; max_comparisons fails the call with scan_too_large before that pass when
        every pair of the same type would be more pairs.

        @param type (str | None): only entities of this type and the types it may merge with, ignoring letter case.
        @param threshold (float): the name similarity a similarity pair needs, in (0, 1].
        @param limit (int): the most groups to return.
        @param max_comparisons (int | None): the most same-type name and alias pairs the similarity pass may compare,
            at least 1, or None for no bound.
        @return (list[DuplicateEntityGroup]): each group's entity ids in id order, reason, and confidence; highest
            confidence first, then by id.
        """
        check_options("maintenance.duplicateEntities", options, ["type", "threshold", "limit", "max_comparisons"])
        _ops._require_optional_text("type filter", type)
        resolver = resolution.DefaultResolver(fuzzy=True, threshold=threshold)
        _ops._require_int("limit", limit)
        if limit < 1:
            raise ValidationError(f"limit must be >= 1, got {limit}", field="limit")
        if max_comparisons is not None:
            _ops._require_int("max_comparisons", max_comparisons)
            if max_comparisons < 1:
                raise ValidationError(f"max_comparisons must be >= 1, got {max_comparisons}", field="max_comparisons")
        return await resolution.duplicate_entities(
            await self._c._reader(),
            self._c.namespace,
            resolver,
            type=None if type is None else _ops._clean_text(type),
            limit=int(limit),
            schema=self._c.schema,
            max_comparisons=None if max_comparisons is None else int(max_comparisons),
        )

    @_running
    async def rename_type(
        self,
        old: str,
        new: str,
        *,
        kind: Literal["entity", "relation"] = "entity",
        dry_run: bool = True,
        **options: Unpack[_NoOptions],
    ) -> RenameTypeResult:
        """Rename an entity or relation type across stored data, moving what has it to the new type and id.

        Every entity of type old, ignoring letter case and placeholders included, takes type new and the id
        new:<name part>. Its relations move with every version, relation, preference, and decision ids derived from it
        are derived again, and its evidence, profile, decision links, and the merge records it survived follow. With
        kind="relation", every version of every relation of type old takes type new, its id derived again when it was
        derived, with its evidence, decision steps, and retirements. A new id that is already stored is a conflict: a
        dry run lists it, and an apply raises ConflictError before writing. With a schema, a type it does not declare
        gives an unknown_entity_type or unknown_relation_type warning, or fails in strict mode.

        @param old (str): the type to rename.
        @param new (str): the new type; with a schema, an alias becomes its type name.
        @param kind (str): "entity" or "relation".
        @param dry_run (bool): count what would move without moving it; True by default.
        @return (RenameTypeResult): the entities, relations, preferences, and decisions that move, the conflicting
            ids, and schema warnings.
        """
        check_options("maintenance.renameType", options, ["kind", "dry_run"])
        _ops._require_text("old type", old, "old")
        _ops._require_text("new type", new, "new")
        _ops._require_choice("kind", kind, frozenset({"entity", "relation"}))
        _ops._require_bool("dry_run", dry_run)
        await self._c._ensure_ready()
        schema = self._c.schema
        given = _ops._clean_text(new)
        if kind == "entity":
            new = canonical_entity_type(_ops._clean_text(new), schema)
            _ops._validate_entity_identity(_ids.entity_id(new, new), new, new)
            declared = schema is None or new in {t.name for t in schema.entities}
            rename = _m.rename_entity_type
        else:
            new = normalize_rel_type(canonical_relation_type(_ops._clean_text(new), schema))
            _ops._reject_reserved_rel_type(new, new)
            declared = schema is None or new in _relation_index(schema)
            rename = _m.rename_relation_type
        same = canonical_entity_type(_ops._clean_text(old), schema) if kind == "entity" else None
        if same is not None and lower(given) != lower(new) and lower(same) == lower(new):
            raise ValidationError(
                f"new type {given!r} is an alias of {new!r} in the schema, so renaming {old!r} to it changes nothing",
                field="new",
            )
        warnings = self._type_warnings(kind, new, declared, "new", old)
        if dry_run:
            result = await rename(await self._c._reader(), self._c.namespace, old, new, False)
        else:
            result = await self._c._write(rename, old, new, True)
            moved = (result.relations, "relations") if kind == "relation" else (result.entities, "entities")
            _log.info("renamed %d %s of type %r to %r in namespace %r", *moved, old, new, self._c.namespace)
        if not (result.relations if kind == "relation" else result.entities):
            wanted = result.old if kind == "relation" else _ops.entity_type_key(old)
            key = str if kind == "relation" else _ops.entity_type_key
            reader = await self._c._reader()
            warnings += await _unstored_type(reader, self._c.namespace, kind, result.old, wanted, key)
        result.warnings = warnings
        return result

    @_running
    async def migrate_attributes(
        self,
        type: str,
        action: Literal["rename", "drop", "default"],
        *,
        from_key: str | None = None,
        to_key: str | None = None,
        key: str | None = None,
        value: object = None,
        dry_run: bool = True,
        **options: Unpack[_NoOptions],
    ) -> MigrateAttributesResult:
        """Rename, drop, or default one property key on every entity of a type, leaving its subtypes alone.

        The changed entities are checked against the schema as entities.update checks them, failing in strict mode.

        @param type (str): the entity type, ignoring letter case; with a schema, an alias matches its type.
        @return (MigrateAttributesResult): how many entities change and the rename targets already taken.
        """
        check_options("maintenance.migrateAttributes", options, ["from_key", "to_key", "key", "value", "dry_run"])
        _ops._require_text("type", type)
        _ops._require_choice("action", action, frozenset({"default", "drop", "rename"}), attach=True)
        _ops._require_bool("dry_run", dry_run)
        if action == "rename":
            _ops._require_text("from_key", from_key)
            _ops._require_text("to_key", to_key)
            if from_key == to_key or key is not None or value is not None:
                raise ValidationError("rename needs distinct from_key and to_key and no key or value")
            _ops._require_json_mapping("properties", {cast(str, from_key): None, cast(str, to_key): None})
        else:
            _ops._require_text("key", key)
            if from_key is not None or to_key is not None or (action == "drop" and value is not None):
                raise ValidationError("drop and default take key, with value only for default")
            name = cast(str, key)
            value = cast(dict, _ops._require_json_mapping("properties", {name: value}))[name]
        await self._c._ensure_ready()
        canonical = partial(canonical_entity_type, schema=self._c.schema)
        given, asked, type = type, _ops._clean_text(type), _ops.entity_type_key(type, canonical=canonical)
        if self._c.schema is not None:
            names = {_ops.entity_type_key(t.name): t.name for t in self._c.schema.entities}
            if type not in names:
                close = suggest_key(type, sorted(names))
                raise ValidationError(
                    f"entity type {given!r} is not in the schema{did_you_mean(close and names[close])}",
                    code="schema_violation",
                    field="type",
                )
        args = (type, action, from_key, to_key, key, value, not dry_run, canonical, self._c._schema_check)
        if dry_run:
            result = await _m.migrate_attributes(await self._c._reader(), self._c.namespace, *args)
        else:
            result = await self._c._write(_m.migrate_attributes, *args)
            _log.info(
                "migrated attributes of %d entities of type %r in namespace %r "
                "(action=%r, from_key=%r, to_key=%r, key=%r)",
                result.entities,
                type,
                self._c.namespace,
                action,
                from_key,
                to_key,
                key,
            )
        if not result.entities:
            key_of = partial(_ops.entity_type_key, canonical=canonical)
            reader = await self._c._reader()
            result.warnings = await _unstored_type(reader, self._c.namespace, "entity", asked, type, key_of)
        return result


trace_methods(
    Maintenance, ("decay", "prune", "dedupe_relations", "duplicate_entities", "rename_type", "migrate_attributes")
)
