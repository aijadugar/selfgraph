from __future__ import annotations

import asyncio
import contextlib
import math
import re
import threading
from collections import Counter
from collections.abc import AsyncIterator, Callable, Collection, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from functools import lru_cache, partial
from typing import Any, Literal, NoReturn, Protocol, cast, get_args, runtime_checkable

from pydantic import BaseModel, Field

from . import _ops
from . import ids as _ids
from ._maintenance import _move_evidence, _relation_ids, evidence_at, move_relations, scan_live_merges
from ._marks import UPPERCASE_CLASS
from ._payload import context_payload
from ._preview import EdgePreview
from ._serde import (
    L_ENTITY,
    L_EVIDENCE,
    L_MERGE,
    L_MERGE_ENTRY,
    L_PROFILE,
    L_SOURCE_VERSION,
    L_TRACE,
    PREFERENCE_EDGE_TYPES,
    R_CONSIDERED,
    _dumps,
    _loads,
    _parse_iso,
    _stored_json,
    decode_entity,
    decode_evidence,
    encode_evidence_props,
    from_iso,
    json_iso,
    now,
    to_iso,
)
from ._tracing import llm_attributes, traced
from ._unicode import DECIMAL_CLASS, LETTER_CLASS, LazyPattern, casefold
from .errors import ConflictError, ExtractionError, NotFoundError, ValidationError, needs_llm, stored_data_error
from .extraction.extractor import _FALLBACK_TYPE
from .llm.base import LLMArg, resolve_llm
from .models import (
    DecisionTraceInput,
    DuplicateEntityGroup,
    Entity,
    EntityInput,
    EntityMatch,
    Evidence,
    EvidenceInput,
    Extraction,
    InsertResult,
    InsertWarning,
    MergeRecord,
    MergeRewrite,
    Preference,
    PreferenceInput,
    Relation,
    RelationInput,
    UnmergeResult,
)
from .protocols import GraphPrimitives, LLMClient
from .retrieval import _fold, _name_tokens, _plain
from .schema import Schema, _entity_index, _lineage, _require_mode, canonical_entity_type

__all__ = [
    "SameEntity",
    "EntityResolver",
    "ResolutionDecision",
    "DefaultResolver",
    "LLMResolver",
    "ResolverMode",
    "as_resolver",
    "require_resolver",
    "jaro_winkler",
    "token_jaccard",
    "name_similarity",
]

ResolverMode = Literal["exact", "default", "fuzzy", "llm"]

_FALLBACK_KEY = _ops.entity_type_key(_FALLBACK_TYPE)
_DEFAULT_THRESHOLD = 0.92
_DEFAULT_BAND = (0.8, 0.92)
_MAX_QUESTIONS = 3
_ALIAS_CONFIDENCE = 0.95
_ACRONYM_MAX = 4
_HONORIFICS = frozenset(
    {"mr", "mrs", "ms", "miss", "mx", "dr", "prof", "professor", "sir", "dame", "lord", "lady", "rev"}
)
_PREFIX_LIMIT = 4
_PREFIX_SCALE = 0.1
_SCORE_SLACK = 1e-9
_GENERATIONAL = frozenset({"jr", "sr"})
_DETERMINERS = frozenset({"the", "a", "an", "this", "that", "these", "those"})
_ROMAN = LazyPattern("x{0,3}(?:ix|iv|v?i{0,3})")
_DUPLICATE_REASONS = ("external_id", "alias", "similarity")
_DIGITS = LazyPattern(f"[{DECIMAL_CLASS}]+")
_NUMBERS = LazyPattern(f"[{DECIMAL_CLASS}]+[{LETTER_CLASS}]*")
_TRAILING_CAPITAL = LazyPattern(f"(?<=[{LETTER_CLASS}])(?<![{UPPERCASE_CLASS}])[{UPPERCASE_CLASS}](?![{LETTER_CLASS}])")
_SYMBOL_WORDS = frozenset(
    {*(word.strip() for _, word in _ids._SYMBOL_WORDS), _ids._DOT_WORD.strip(), _ids._SIGN_WORD.strip()}
)
_SCAN_SLOTS = threading.BoundedSemaphore(2)
_SCAN_POLL_S = 0.05
_Surface = tuple[str, Counter[str], frozenset[tuple[str, int]], frozenset[str]]
_GATE_SCAN_LIMIT = 256
_LLM_SYSTEM = (
    "You decide whether two mentions name the same real-world entity. Answer same=true only when you are "
    "confident they are the same entity; different entities with similar names are not the same."
)


class ResolutionDecision(BaseModel):
    target_id: str | None = None
    confidence: float | None = None
    reason: str | None = None
    matched: list[str] = Field(default_factory=list)


@runtime_checkable
class EntityResolver(Protocol):
    async def resolve(self, candidate: EntityInput, existing: Sequence[Entity]) -> ResolutionDecision: ...


class SameEntity(BaseModel):
    same: bool


_SameEntity = SameEntity


def _jaro(a: str, b: str) -> float:
    """Score two strings by Jaro similarity over code points.

    @param a (str): the first string.
    @param b (str): the second string.
    @return (float): the similarity in [0, 1].
    """
    if a == b:
        return 1.0
    la, lb = len(a), len(b)
    if not la or not lb:
        return 0.0
    window = max(max(la, lb) // 2 - 1, 0)
    a_hit = [False] * la
    b_hit = [False] * lb
    matches = 0
    for i, ch in enumerate(a):
        for j in range(max(0, i - window), min(lb, i + window + 1)):
            if not b_hit[j] and b[j] == ch:
                a_hit[i] = b_hit[j] = True
                matches += 1
                break
    if not matches:
        return 0.0
    transposed = 0
    j = 0
    for i in range(la):
        if a_hit[i]:
            while not b_hit[j]:
                j += 1
            if a[i] != b[j]:
                transposed += 1
            j += 1
    return (matches / la + matches / lb + (matches - transposed / 2) / matches) / 3


def jaro_winkler(a: str, b: str) -> float:
    """Score two strings by Jaro-Winkler similarity over code points, with the prefix bonus capped at four.

    @param a (str): the first string.
    @param b (str): the second string.
    @return (float): the similarity in [0, 1].
    """
    jaro = _jaro(a, b)
    prefix = 0
    for x, y in zip(a[:_PREFIX_LIMIT], b[:_PREFIX_LIMIT], strict=False):
        if x != y:
            break
        prefix += 1
    return jaro + prefix * _PREFIX_SCALE * (1 - jaro)


def token_jaccard(a: str, b: str) -> float:
    """Score two texts by the Jaccard overlap of their casefolded tokens, with +, #, and word-leading dots as words.

    @param a (str): the first text.
    @param b (str): the second text.
    @return (float): the overlap in [0, 1], 0 when either side has no tokens.
    """
    ta, tb = _surface(a)[3], _surface(b)[3]
    return len(ta & tb) / len(ta | tb) if ta and tb else 0.0


def name_similarity(a: str, b: str) -> float:
    """Score two entity names lexically: the higher of folded Jaro-Winkler and token Jaccard.

    @param a (str): the first name.
    @param b (str): the second name.
    @return (float): the similarity in [0, 1].
    """
    return _scored(_surface(a), _surface(b), 0.0)


@lru_cache(maxsize=1 << 16)
def _surface(name: str) -> _Surface:
    """The folded form, character counts, and content tokens of a name, cached since similarity compares each often.

    @param name (str): the name or alias.
    @return (_Surface): the stripped folded form, the count of each of its code points, each code point with its
        occurrence number, and the casefolded content tokens with + and # spelled out as words.
    """
    name = _ids.clean_name(name)
    folded = _fold(name)
    counts = Counter(folded)
    held = frozenset((char, nth) for char, n in counts.items() for nth in range(1, n + 1))
    return folded, counts, held, frozenset(_name_tokens(_ids._spell_symbols(name)))


def _scored(a: _Surface, b: _Surface, floor: float) -> float:
    """Score two names as name_similarity does, skipping Jaro-Winkler when too few characters are shared to reach floor.

    @param a (_Surface): the first name's surface (see _surface).
    @param b (_Surface): the second name's surface.
    @param floor (float): the similarity that matters; a pair that cannot reach it may score lower than its similarity.
    @return (float): the similarity, exact whenever it reaches the floor. Token overlap ignores word order, so for names
        that do not fold alike it counts at most the default threshold, below an exact match.
    """
    (fa, _, ha, ta), (fb, _, hb, tb) = a, b
    jaccard = len(ta & tb) / len(ta | tb) if ta and tb else 0.0
    if fa != fb:
        jaccard = min(jaccard, _DEFAULT_THRESHOLD)
    need = 0 if fa == fb else _overlap_needed(len(fa), len(fb), floor)
    if need is None or len(ha & hb) < need:
        return jaccard
    return max(jaro_winkler(fa, fb), jaccard)


@lru_cache(maxsize=1 << 16)
def _name_words(name: str) -> tuple[str, ...]:
    """Split a name into its folded word tokens, cached because resolution compares each name against many.

    @param name (str): the entity name.
    @return (tuple[str, ...]): the folded letter and digit runs, in order.
    """
    return tuple(_ids._word_runs(_ids._spell_symbols(_fold(_ids.clean_name(name)))))


def _words(name: str) -> list[str]:
    """Split a name into its folded word tokens.

    @param name (str): the entity name.
    @return (list[str]): the folded letter and digit runs, in order.
    """
    return list(_name_words(name))


def _suffix(word: str) -> bool:
    """Report whether a folded word is a generational or regnal suffix (Jr, Sr, II to XXXIX) or a spelled symbol.

    @param word (str): the folded word token.
    @return (bool): True when the word must match for two names to merge by similarity.
    """
    return word in _GENERATIONAL or word in _SYMBOL_WORDS or (len(word) > 1 and _ROMAN.fullmatch(word) is not None)


@lru_cache(maxsize=1 << 16)
def _distinguisher_tuple(name: str) -> tuple[tuple[str, ...], tuple[str, ...], tuple[str, ...]]:
    """Collect the distinguishing tokens of a name, cached by the name.

    @param name (str): the entity name.
    @return (tuple[tuple[str, ...], tuple[str, ...], tuple[str, ...]]): the sorted digit runs, single letters, and
        suffixes.
    """
    words = _name_words(name)
    digits = tuple(sorted(d for w in words for d in _NUMBERS.findall(w)))
    capitals = [_fold(c) for c in _TRAILING_CAPITAL.findall(name)]
    letters = tuple(sorted([*(t for t in words if len(t) == 1 and not _DIGITS.fullmatch(t)), *capitals]))
    suffixes = tuple(sorted(t for t in words if _suffix(t)))
    return digits, letters, suffixes


def _distinguishers(name: str) -> tuple[list[str], list[str], list[str]]:
    """Collect the tokens that tell apart otherwise similar names: numbers, single letters, and suffixes.

    @param name (str): the entity name.
    @return (tuple[list[str], list[str], list[str]]): the sorted digit runs, each with the letters right after it
        (4o, 3rd), the sorted single letters (single-letter words and a lone capital ending a word after a letter that
        is not a capital, as in CompanyA), and the sorted generational suffixes (Jr, Sr, II to XXXIX) and spelled-out
        symbols (plus for +, sharp for #, dot for a dot that starts a word).
    """
    digits, letters, suffixes = _distinguisher_tuple(name)
    return list(digits), list(letters), list(suffixes)


@lru_cache(maxsize=1 << 12)
def _type_key(etype: str) -> str:
    """The comparison key of an entity type, cached because every candidate is scored against many entities.

    @param etype (str): the entity type.
    @return (str): the case-folded type key.
    """
    return _ops.entity_type_key(etype)


def _misspelled(a: str, b: str, threshold: float) -> bool:
    """Report whether two folded words are close enough to be one word misspelled, not two words that start alike.

    @param a (str): the first word.
    @param b (str): the second word.
    @param threshold (float): the similarity to reach.
    @return (bool): True when Jaro similarity reaches the threshold, or Jaro-Winkler does and at most one letter in six
        of the longer word, or one letter of a shorter word, has no match in the other.
    """
    if _jaro(a, b) >= threshold:
        return True
    longest = max(len(a), len(b))
    unmatched = longest - (Counter(a) & Counter(b)).total()
    return unmatched <= max(1, longest // 6) and jaro_winkler(a, b) >= threshold


def _covered(words: list[str], others: list[str], threshold: float, strict: bool) -> bool:
    """Report whether every word has a counterpart among the other name's words.

    A counterpart is a word one of the two starts with (an initial or a short form) or one whose Jaro-Winkler
    similarity reaches the threshold.

    @param words (list[str]): the folded words that need a counterpart.
    @param others (list[str]): the other name's folded words.
    @param threshold (float): the per-word similarity a counterpart needs.
    @param strict (bool): also require a similar word to pass _misspelled.
    @return (bool): True when every word has a counterpart.
    """
    alike = _misspelled if strict else lambda w, o, floor: jaro_winkler(w, o) >= floor
    return all(any(w.startswith(o) or o.startswith(w) or alike(w, o, threshold) for o in others) for w in words)


def _extra_word(a: str, b: str, threshold: float) -> bool:
    """Report whether one of two names has a word that the other lacks, read without an organization's legal form.

    @param a (str): the first name.
    @param b (str): the second name.
    @param threshold (float): the per-word similarity a counterpart needs.
    @return (bool): True when a word other than a corporate suffix or an initial before another word has no strict
        counterpart, unless the names only space the same letters differently.
    """
    cores = [_words(_ids._canonical_name("company", name)) for name in (a, b)]
    needed = [
        [w for i, w in enumerate(core, 1) if (len(w) > 1 or i == len(core)) and w not in _ids._ENTITY_SUFFIXES]
        for core in cores
    ]
    return "".join(cores[0]) != "".join(cores[1]) and not (
        _covered(needed[0], cores[1], threshold, True) and _covered(needed[1], cores[0], threshold, True)
    )


def distinct_names(a: str, b: str, threshold: float = _DEFAULT_THRESHOLD, strict: bool = False) -> bool:
    """Report whether two similar names carry different distinguishing tokens, so they must not merge by similarity.

    Names differ when their digit runs, each with the letters right after it, differ as multisets (Employee1 and
    Employee2, Project 12 and Project 13, GPT-4 and GPT-4o), when their generational suffixes (Jr, Sr, II to XXXIX)
    differ (Bobby Tables Jr and Bobby Tables, Henry VII and Henry VIII), when their + and # symbols or word-leading
    dots differ (C, C++, and C#; .NET and NET), when both have single letters and those differ (Model A and
    Model B, CompanyA and CompanyB), or when both have several words and a word of the shorter name (of either, at
    equal length) has no counterpart in the other: no word that starts with it or that it starts with, and none within
    the threshold by Jaro-Winkler. So Katherine Zorkfuzzy and Katherine Zorkdefault differ, while Jon Smithers and
    Jonathan Smithers do not. A strict check, for a merge no LLM confirms, also tells apart one-word names and words
    that only start alike, so Austria and Australia differ while Microsoft and Microsft do not, and needs every word of
    both names but initials before another word and corporate suffixes to have a counterpart, so Windows 10 Pro and
    Windows 10 differ while John F Kennedy and John Kennedy, or Wal Mart Stores and Walmart Stores, do not.

    @param a (str): the first name.
    @param b (str): the second name.
    @param threshold (float): the per-word Jaro-Winkler similarity that counts as the same word.
    @param strict (bool): also require similar words to pass _misspelled.
    @return (bool): True when a similarity or LLM merge between the names is not allowed.
    """
    words_a, words_b = _words(a), _words(b)
    digits_a, letters_a, suffixes_a = _distinguishers(a)
    digits_b, letters_b, suffixes_b = _distinguishers(b)
    if digits_a != digits_b or suffixes_a != suffixes_b or (letters_a and letters_b and letters_a != letters_b):
        return True
    if len(words_a) == len(words_b) == 1:
        return strict and not _misspelled(words_a[0], words_b[0], threshold)
    if min(len(words_a), len(words_b)) > 1 and (
        (len(words_a) <= len(words_b) and not _covered(words_a, words_b, threshold, strict))
        or (len(words_b) <= len(words_a) and not _covered(words_b, words_a, threshold, strict))
    ):
        return True
    return strict and _extra_word(a, b, threshold)


@lru_cache(maxsize=1 << 16)
def _folded_forms(name: str, aliases: tuple[str, ...], collapse: bool = True) -> frozenset[str]:
    """The folded name and aliases of an entity, cached since resolution compares each one against many.

    @param name (str): the name.
    @param aliases (tuple[str, ...]): the aliases.
    @param collapse (bool): collapse internal whitespace for resolution, or preserve it for lookups.
    @return (frozenset[str]): the stripped, folded forms.
    """
    return frozenset(_fold(" ".join(f.split()) if collapse else f) for f in map(_ids.clean_name, (name, *aliases)))


def _mergeable_alias(alias: str) -> bool:
    """Report whether an alias may merge two entities on its own in the default resolver.

    An alias that starts with a determiner or is written all in lowercase is kept on the entity for display and
    lookups, but does not trigger an alias or fuzzy merge by itself.

    @param alias (str): the cleaned alias.
    @return (bool): True when the alias may participate in default resolution.
    """
    parts = alias.split()
    if not parts or _fold(parts[0]) in _DETERMINERS:
        return False
    cased = re.sub(r"[\u10d0-\u10ff]", "", alias)
    return cased != cased.lower() or cased == cased.upper()


def _mergeable_aliases(aliases: Sequence[str]) -> tuple[str, ...]:
    """Filter aliases to those allowed to trigger a default-resolver merge.

    @param aliases (Sequence[str]): the entity's aliases.
    @return (tuple[str, ...]): the mergeable aliases, cleaned, in order.
    """
    return tuple(a for a in map(_ids.clean_name, aliases) if _mergeable_alias(a))


def _forms(ent: EntityInput | Entity) -> frozenset[str]:
    """The folded name and mergeable aliases of a candidate or an existing entity.

    @param ent (EntityInput | Entity): the entity.
    @return (frozenset[str]): the stripped, folded forms.
    """
    return _folded_forms(ent.name, _mergeable_aliases(ent.aliases))


def match_keys(name: str, aliases: Sequence[str], external_ids: Mapping[str, str]) -> frozenset[str]:
    """The keys an entity is indexed under for the default resolver: name, mergeable aliases, and external ids.

    Two entities share a key exactly when the default resolver's alias or external id signal can fire between them.

    @param name (str): the name.
    @param aliases (Sequence[str]): the aliases.
    @param external_ids (Mapping[str, str]): the external ids.
    @return (frozenset[str]): the keys.
    """
    mergeable = _mergeable_aliases(aliases)
    forms = (f"form:{f}" for f in (_folded_forms(name, mergeable) | _folded_forms(name, mergeable, False)))
    return frozenset((*forms, *(f"xid:{_dumps([k, v])}" for k, v in external_ids.items())))


def lookup_keys(eid: str, name: str, aliases: Sequence[str], external_ids: Mapping[str, str]) -> frozenset[str]:
    """The keys a store indexes an entity under: match keys, all folded forms, and accent-free forms for lookups.

    @param eid (str): the entity id.
    @param name (str): the name.
    @param aliases (Sequence[str]): the aliases.
    @param external_ids (Mapping[str, str]): the external ids.
    @return (frozenset[str]): the keys.
    """
    all_forms = _folded_forms(name, tuple(aliases)) | _folded_forms(name, tuple(aliases), False)
    forms = {f"form:{f}" for f in all_forms}
    plain = {f"plain:{_plain(f)}" for f in (*all_forms, eid.partition(":")[2])}
    return match_keys(name, aliases, external_ids) | forms | plain


def _surface_match(candidate: EntityInput, ent: Entity) -> bool:
    """Report whether any of the candidate's name and aliases matches the entity's name or one of its aliases.

    @param candidate (EntityInput): the candidate entity.
    @param ent (Entity): the existing entity.
    @return (bool): True on a folded match.
    """
    return not _forms(candidate).isdisjoint(_forms(ent))


def _initials(name: str) -> str:
    """Join the first letter of each word of a name.

    @param name (str): the entity name.
    @return (str): the initialism the name spells, folded.
    """
    return "".join(w[:1] for w in _name_words(name))


def _embeds(name: str, initial: str) -> bool:
    """Report whether a name begins with an acronym's letters and then carries more words, as U.S. Steel does for US.

    @param name (str): the entity name.
    @param initial (str): the folded acronym.
    @return (bool): True when the name's leading words spell the acronym and other words follow, corporate suffixes
        aside.
    """
    core = [w for w in _name_words(name) if w not in _ids._ENTITY_SUFFIXES]
    spelled = ""
    for i, word in enumerate(core):
        spelled += word
        if not initial.startswith(spelled):
            return False
        if spelled == initial:
            return i < len(core) - 1
    return False


def _generic_alias(raw: str, names: tuple[str, str]) -> bool:
    """Report whether a shared alias says too little to tie two differently named entities together.

    @param raw (str): the alias as written.
    @param names (tuple[str, str]): the two entities' names.
    @return (bool): True for a corporate suffix or number, an uppercase acronym of at most four letters that no
        name spells, that both names spell out as their own initials, or that a longer name carries inside it, or a
        word or words that only part of a name holds when the names conflict. Honorifics such as Mr. and Dr. count
        for nothing in any of these.
    """
    words = _name_words(raw)
    core = tuple(w for w in words if w not in _HONORIFICS)
    if all(w in _ids._ENTITY_SUFFIXES or _DIGITS.fullmatch(w) for w in core):
        return True
    initial = "".join(words)
    if raw.isupper() and len(initial) <= _ACRONYM_MAX:
        spelled = [_initials(n) == initial or "".join(_name_words(n)) == initial for n in names]
        expanded = [_initials(n) == initial and "".join(_name_words(n)) != initial for n in names]
        return not any(spelled) or all(expanded) or any(_embeds(n, initial) for n in names)
    part = any(set(core) < {w for w in _name_words(n) if w not in _HONORIFICS} for n in names)
    return part and distinct_names(*names)


def _alias_binds(candidate: EntityInput, ent: Entity) -> bool:
    """Report whether the surface forms two entities share are enough to merge them.

    A shared name always is. When only aliases are shared and the names differ, one alias must be specific to both.

    @param candidate (EntityInput): the candidate entity.
    @param ent (Entity): the existing entity.
    @return (bool): True when the shared forms tie the entities together.
    """
    shared = _forms(candidate) & _forms(ent)
    if not shared or not shared.isdisjoint(_folded_forms(candidate.name, (ent.name,))):
        return bool(shared)
    names = (candidate.name, ent.name)
    return any(
        _fold(" ".join(raw.split())) in shared and not _generic_alias(raw, names)
        for raw in (*candidate.aliases, *ent.aliases)
    )


def _no_match() -> ResolutionDecision:
    return ResolutionDecision(target_id=None, confidence=0.0, reason="no_match")


class DefaultResolver:
    def __init__(self, *, fuzzy: bool = False, threshold: float = _DEFAULT_THRESHOLD) -> None:
        """An LLM-free resolver: id, external id, and alias matches merge; lexical similarity merges when fuzzy.

        @param fuzzy (bool): also merge same-type names whose similarity reaches the threshold, and within one batch.
        @param threshold (float): the similarity a fuzzy merge needs, in (0, 1].
        """
        _require_unit("threshold", threshold, open_low=True)
        self.fuzzy = bool(fuzzy)
        self.threshold = float(threshold)

    @property
    def within_batch(self) -> bool:
        """Whether entities earlier in the same insert are offered as merge targets: only when fuzzy.

        @return (bool): True when fuzzy.
        """
        return self.fuzzy

    async def resolve(self, candidate: EntityInput, existing: Sequence[Entity]) -> ResolutionDecision:
        return self.decide(candidate, existing)

    def score(self, candidate: EntityInput, ent: Entity) -> tuple[float, str] | None:
        """Score one existing entity as the candidate's merge target by the first signal that fires.

        @param candidate (EntityInput): the candidate entity.
        @param ent (Entity): the existing entity.
        @return (tuple[float, str] | None): the confidence and reason, or None when no signal fires.
        """
        return self._scorer(candidate)(ent)

    def _scorer(self, candidate: EntityInput) -> Callable[[Entity], tuple[float, str] | None]:
        """Score existing entities against one candidate, deriving the candidate's type, id, and forms once.

        @param candidate (EntityInput): the candidate entity.
        @return (Callable[[Entity], tuple[float, str] | None]): score for one existing entity.
        """
        ctype = _ops._clean_text(candidate.type)
        ckey = _type_key(ctype)
        names = (candidate.name, *_mergeable_aliases(candidate.aliases))
        derived: list[str] = []

        def cid() -> str:
            if not derived:
                derived.append(candidate.id or _ids.entity_id(ctype, _ops._clean_text(candidate.name)))
            return derived[0]

        def score(ent: Entity) -> tuple[float, str] | None:
            ekey = _type_key(ent.type)
            if cid() == ent.id:
                return 1.0, "id"
            if any(
                key in candidate.external_ids and candidate.external_ids[key] != value
                for key, value in ent.external_ids.items()
            ):
                return None
            if ckey == _FALLBACK_KEY and ekey != ckey:
                return (_ALIAS_CONFIDENCE, "alias") if _alias_binds(candidate, ent) else None
            if any(candidate.external_ids.get(key) == value for key, value in ent.external_ids.items()):
                return 1.0, "external_id"
            if _alias_binds(candidate, ent):
                return _ALIAS_CONFIDENCE, "alias"
            if self.fuzzy and ekey == ckey:
                similarity = self._similarity(names, (ent.name, *_mergeable_aliases(ent.aliases)))[0]
                if similarity >= self.threshold:
                    return similarity, "similarity"
            return None

        return score

    def _similarity(self, names: Sequence[str], others: Sequence[str]) -> tuple[float, list[str]]:
        """Score the closest pair of surface forms that no distinguishing token keeps apart.

        @param names (Sequence[str]): the candidate's name and aliases.
        @param others (Sequence[str]): the existing entity's name and aliases.
        @return (tuple[float, list[str]]): the highest similarity of a pair that may merge and that pair, 0 and no pair
            when none may. Forms that fold alike belong to the alias signal and never score here.
        """
        theirs = [(b, _surface(b)) for b in others]
        pair = (names[0], others[0])
        best = 0.0
        closest: list[str] = []
        for i, a in enumerate(names):
            mine = _surface(a)
            for j, (b, surface) in enumerate(theirs):
                sim = _scored(mine, surface, self.threshold)
                if (
                    sim > best
                    and sim >= self.threshold
                    and mine[0] != surface[0]
                    and not distinct_names(a, b, self.threshold, True)
                    and not (i and _generic_alias(a, pair))
                    and not (j and _generic_alias(b, pair))
                ):
                    best, closest = sim, [a, b]
        return best, closest

    def _matched(self, candidate: EntityInput, ent: Entity, reason: str) -> list[str]:
        """The forms behind a match: the id, the external id as system=id, or the candidate's and the entity's form.

        @param candidate (EntityInput): the candidate entity.
        @param ent (Entity): the entity it matched.
        @param reason (str): the signal that fired.
        @return (list[str]): what matched.
        """
        if reason == "id":
            return [ent.id]
        if reason == "external_id":
            return [next(f"{k}={v}" for k, v in sorted(ent.external_ids.items()) if candidate.external_ids.get(k) == v)]
        mine, theirs = (
            (candidate.name, *_mergeable_aliases(candidate.aliases)),
            (ent.name, *_mergeable_aliases(ent.aliases)),
        )
        if reason == "similarity":
            return self._similarity(mine, theirs)[1]
        shared = _forms(candidate) & _forms(ent)
        names = (candidate.name, ent.name)
        picks = [f for f in names if _folded_forms(f, ()) <= shared] or [
            raw
            for raw in (*candidate.aliases, *ent.aliases)
            if _folded_forms(raw, ()) <= shared and not _generic_alias(raw, names)
        ]
        if not picks:
            return []
        key = _folded_forms(picks[0], ())
        return [next(f for f in side if _folded_forms(f, ()) == key) for side in (mine, theirs)]

    def matches(self, candidate: EntityInput, existing: Sequence[Entity]) -> list[tuple[float, str, str]]:
        """Score every entity a signal ties to the candidate: highest confidence first, ties to the smallest id.

        @param candidate (EntityInput): the candidate entity.
        @param existing (Sequence[Entity]): the type-compatible entities it may merge into.
        @return (list[tuple[float, str, str]]): the confidence, id, and reason of each match.
        """
        score = self._scorer(candidate)
        scored = ((score(ent), ent.id) for ent in existing)
        return sorted(((s[0], eid, s[1]) for s, eid in scored if s is not None), key=lambda b: (-b[0], b[1]))

    def decide(self, candidate: EntityInput, existing: Sequence[Entity]) -> ResolutionDecision:
        """Pick the merge target: highest confidence, ties to the lexicographically smallest id.

        Signal 3 (alias) matches any candidate surface form (name or alias) against any target surface form, so a
        candidate alias equal to two entities' names or aliases ties at the alias confidence and the smallest id wins.
        A fuzzy similarity compares every surface form of both sides too.

        @param candidate (EntityInput): the candidate entity.
        @param existing (Sequence[Entity]): the type-compatible entities it may merge into.
        @return (ResolutionDecision): the decision, with target_id None when nothing matches.
        """
        found = self.matches(candidate, existing)
        if not found:
            return _no_match()
        confidence, target, reason = found[0]
        ent = next(e for e in existing if e.id == target)
        matched = self._matched(candidate, ent, reason)
        return ResolutionDecision(target_id=target, confidence=confidence, reason=reason, matched=matched)


def _lookup_score(name: str, form: str, plain: str, ent: Entity, fuzzy: bool) -> tuple[float, str] | None:
    """Score one entity as a match for a looked up name, by the default resolver's id, alias and similarity signals.

    @param name (str): the cleaned name looked up.
    @param form (str): its folded form.
    @param plain (str): its folded form without accents.
    @param ent (Entity): the stored entity.
    @param fuzzy (bool): also score similar names, as a fuzzy merge would.
    @return (tuple[float, str] | None): the score and what matched, or None when nothing does.
    """
    forms = _folded_forms(ent.name, tuple(ent.aliases), False)
    eid = _ids.entity_id(ent.type, name)
    if _fold(ent.name.strip()) == form or eid == ent.id:
        return 1.0, "name"
    if form in forms:
        return 1.0, "alias"
    if _plain(ent.name) == plain or _plain(eid) == _plain(ent.id):
        return _ALIAS_CONFIDENCE, "name"
    if plain in {_plain(f) for f in forms}:
        return _ALIAS_CONFIDENCE, "alias"
    if fuzzy and not distinct_names(name, ent.name, _DEFAULT_THRESHOLD, True):
        similarity = name_similarity(name, ent.name)
        if similarity >= _DEFAULT_THRESHOLD:
            return similarity, "similarity"
    return None


def _lookup_index(name: str, types: list[str] | None) -> list[str]:
    """The index keys a name lookup reads: the folded and accent-free name, and the id names it derives.

    @param name (str): the cleaned name looked up.
    @param types (list[str] | None): the types it derives ids under, or None for the plain and organisation rules.
    @return (list[str]): the keys.
    """
    slugs = {_ids._canonical_name(t, name) for t in (("", "company") if types is None else types)}
    return sorted({f"form:{_fold(name)}", *(f"plain:{_plain(s)}" for s in (name, *slugs))})


async def find_entities(
    runner: GraphPrimitives,
    ns: str,
    name: str | None,
    *,
    type: str | None,
    fuzzy: bool,
    limit: int,
    canonical: Callable[[str], str] | None = None,
    spellings: Callable[[str], list[str]] | None = None,
    external_id: tuple[str, str] | None = None,
) -> list[EntityMatch]:
    """Rank the entities a name or an external id could mean, by the rules entity resolution merges with.

    An exact lookup reads the store's match key table when it has one; a fuzzy one, or a store without it, reads
    every entity in id order. An entity only removed or replaced sources state, with no current relation, is left out.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param name (str | None): the cleaned name to look up, or None to look up external_id.
    @param type (str | None): keep only entities of this type, or None for every type.
    @param fuzzy (bool): also return names whose similarity reaches the default resolver threshold.
    @param limit (int): the most matches to return.
    @param canonical (Callable[[str], str] | None): maps a type to its schema type name, or None for no schema.
    @param spellings (Callable[[str], list[str]] | None): maps a type to every type a stored entity can carry and
        still match it, or None for the type alone.
    @param external_id (tuple[str, str] | None): the system and id to match exactly, when name is None.
    @return (list[EntityMatch]): the matches, highest score first, then declarations before call sites, then by id.
    """
    types = None
    if type is not None:
        types = [(canonical or str)(type)] if spellings is None else spellings(_ops._clean_text(type))
    if external_id is not None:
        system, value = external_id
        index = [f"xid:{_dumps([system, value])}"]

        def score(ent: Entity) -> tuple[float, str] | None:
            return (1.0, "external_id") if ent.external_ids.get(system) == value else None
    elif name is None:
        raise ValidationError("pass a name or external_id", field="name")
    else:
        form, plain = _fold(name), _plain(name)
        index = _lookup_index(name, types)

        def score(ent: Entity) -> tuple[float, str] | None:
            return _lookup_score(name, form, plain, ent, fuzzy)

    key = partial(_ops.entity_type_key, canonical=canonical)
    wanted = None if types is None else {key(t) for t in types}

    async def candidates() -> AsyncIterator[list[dict[str, Any]]]:
        lookup = getattr(runner, "entities_matching", None)
        if lookup is not None and not fuzzy:
            yield await lookup(ns, index)
            return
        async for rows in _ops.scan_nodes(runner, ns, L_ENTITY):
            yield rows

    found: list[EntityMatch] = []
    async for rows in candidates():
        for ent in map(decode_entity, rows):
            hit = None if wanted is not None and key(ent.type) not in wanted else score(ent)
            if hit is not None:
                found.append(EntityMatch(entity=ent, score=hit[0], matched=hit[1]))
    found.sort(key=lambda m: (-m.score, m.entity.type == "CallSite", m.entity.id))
    return await _ops.live_ranked(runner, ns, found, limit, lambda m: m.entity.id)


def _strength(hit: tuple[float, str]) -> tuple[float, int]:
    """Rank a pair's score for picking a group's strongest pair: higher confidence, then external id, alias, similarity.

    @param hit (tuple[float, str]): the confidence and reason.
    @return (tuple[float, int]): the sort key, larger is stronger.
    """
    return hit[0], -_DUPLICATE_REASONS.index(hit[1])


def _root(parent: dict[str, str], eid: str) -> str:
    """Follow a union-find parent map to the root of an entity's group.

    @param parent (dict[str, str]): each joined id's parent.
    @param eid (str): the entity id.
    @return (str): the root id.
    """
    while parent.get(eid, eid) != eid:
        eid = parent[eid]
    return eid


async def duplicate_entities(
    runner: GraphPrimitives,
    ns: str,
    resolver: DefaultResolver,
    *,
    type: str | None,
    limit: int,
    schema: Schema | None,
    max_comparisons: int | None = None,
) -> list[DuplicateEntityGroup]:
    """Group the stored entities a fuzzy default resolver would merge, reading every entity in id order.

    Two entities pair when their types are compatible and the resolver scores one against the other; a group is a
    connected set of pairs and takes the confidence and reason of its strongest pair. Placeholders never pair. The
    pairs are scored on a daemon thread of this call's own, so the event loop keeps serving other calls, store reads
    keep the default executor, and a cancelled call stops its scoring at the next pair. At most two scans run at
    once in a process; a call waits for a slot on the event loop, so waiting can be cancelled.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param resolver (DefaultResolver): the fuzzy resolver that scores each pair.
    @param type (str | None): only entities whose type may merge with this cleaned type, or None for every type.
    @param limit (int): the most groups to return.
    @param schema (Schema | None): the active schema, for type compatibility.
    @param max_comparisons (int | None): the most same-type name and alias pairs the similarity pass may compare, or
        None for no bound.
    @return (list[DuplicateEntityGroup]): the groups, highest confidence first, then by id.
    """
    while not _SCAN_SLOTS.acquire(blocking=False):
        await asyncio.sleep(_SCAN_POLL_S)
    try:
        wanted = None if type is None else compatible_types(type, schema)
        buckets: dict[str, list[Entity]] = {}
        async for rows in _ops.scan_nodes(runner, ns, L_ENTITY):
            for ent in map(decode_entity, rows):
                tkey = _ops.entity_type_key(ent.type)
                if ent.placeholder or (wanted is not None and tkey not in wanted):
                    continue
                for key in (f"type:{tkey}", _derived_key(ent), *match_keys(ent.name, ent.aliases, ent.external_ids)):
                    buckets.setdefault(key, []).append(ent)
        if max_comparisons is not None:
            typed = [bucket for key, bucket in buckets.items() if key.startswith("type:")]
            sizes = [[1 + len(ent.aliases) for ent in bucket] for bucket in typed]
            pairs = sum((sum(names) ** 2 - sum(n * n for n in names)) // 2 for names in sizes)
            if pairs > max_comparisons:
                largest = max(typed, key=len)
                raise ValidationError(
                    f"duplicate_entities would compare {pairs} same-type name and alias pairs, more than "
                    f"max_comparisons {max_comparisons}; the largest type {largest[0].type!r} has "
                    f"{len(largest)} entities",
                    code="scan_too_large",
                    field="max_comparisons",
                )
    except BaseException:
        _SCAN_SLOTS.release()
        raise
    return await _off_loop(partial(_duplicate_groups, buckets, resolver, schema, limit))


async def _off_loop(work: Callable[[threading.Event], list[DuplicateEntityGroup]]) -> list[DuplicateEntityGroup]:
    """Run CPU-bound work on its own daemon thread, and set its stop event when the awaiting call ends.

    A cancelled caller sets the event, so the work stops at its next check instead of running on unseen; the thread
    is a daemon, so it never holds the process open at exit. The caller holds a scan slot; the thread releases it
    when it exits, so a cancelled scan keeps its slot until its scoring has really stopped.

    @param work (Callable[[threading.Event], list[DuplicateEntityGroup]]): the work, given the stop event.
    @return (list[DuplicateEntityGroup]): what the work returned; its exception is raised here.
    """
    loop = asyncio.get_running_loop()
    done: asyncio.Future[list[DuplicateEntityGroup]] = loop.create_future()
    stop = threading.Event()

    def settle(result: list[DuplicateEntityGroup], exc: BaseException | None) -> None:
        if done.done():
            return
        if exc is None:
            done.set_result(result)
        else:
            done.set_exception(exc)

    def run() -> None:
        try:
            outcome: tuple[list[DuplicateEntityGroup], BaseException | None] = (work(stop), None)
        except BaseException as exc:  # noqa: BLE001
            outcome = ([], exc)
        finally:
            _SCAN_SLOTS.release()
        with contextlib.suppress(RuntimeError):
            loop.call_soon_threadsafe(settle, *outcome)

    try:
        threading.Thread(target=run, name="selfgraph-duplicates", daemon=True).start()
    except BaseException:
        _SCAN_SLOTS.release()
        raise
    try:
        return await done
    finally:
        stop.set()


def _derived_key(ent: Entity) -> str:
    """The key of the id a stored entity's name derives under its type.

    @param ent (Entity): the stored entity.
    @return (str): the key, shared by entities whose names derive one id.
    """
    return f"id:{_ids.entity_id(ent.type, ent.name)}"


def _derived_pair(a: Entity, b: Entity) -> tuple[float, str] | None:
    """Pair two stored entities whose names derive one id, as an alias match, unless their external ids conflict.

    @param a (Entity): the first entity.
    @param b (Entity): the second entity.
    @return (tuple[float, str] | None): the alias confidence and reason, or None.
    """
    if _derived_key(a) != _derived_key(b) or any(b.external_ids.get(k, v) != v for k, v in a.external_ids.items()):
        return None
    return _ALIAS_CONFIDENCE, "alias"


def _similar_later(bucket: list[Entity], floor: float) -> Iterator[set[int]]:
    """For each entity of one type, the later ones with a name or alias pair that may reach the floor in similarity.

    A pair can reach it only when its digit runs and suffixes match (see distinct_names) and _scored reaches it. Token
    Jaccard needs a share of the words and Jaro-Winkler a count of the characters (see _overlap_needed); with each
    name's words and characters ranked rarest first, two names that share that many share one of the first few, so
    only pairs sharing one of those are scored.

    @param bucket (list[Entity]): the entities of one type, in id order.
    @param floor (float): the similarity to reach.
    @return (Iterator[set[int]]): for each entity in turn, the positions after it with a pair that may reach the floor.
    """
    forms = []
    for ent in bucket:
        tagged = []
        for name in (ent.name, *_mergeable_aliases(ent.aliases)):
            digits, _, suffixes = _distinguishers(name)
            tagged.append(((tuple(digits), tuple(suffixes)), _surface(name)))
        forms.append(tagged)
    lengths = {len(s[0]) for tagged in forms for _, s in tagged}
    rarity = Counter((tag, tok) for tagged in forms for tag, s in tagged for tok in (*s[2], *s[3]))
    postings: dict[Any, list[int]] = {}
    prefixes: list[set[Any]] = []
    for i, tagged in enumerate(forms):
        mine: set[Any] = set()
        for tag, (folded, _, held, words) in tagged if floor <= 1 else ():
            needs = (_overlap_needed(len(folded), m, floor) for m in lengths)
            shared = min((n for n in needs if n is not None), default=0)
            for toks, need in ((words, max(1, math.ceil(floor * len(words) - _SCORE_SLACK))), (held, shared)):
                if need:
                    mine.update(sorted(((tag, t) for t in toks), key=lambda t: (rarity[t], t))[: len(toks) - need + 1])
        for tok in mine:
            postings.setdefault(tok, []).append(i)
        prefixes.append(mine)
    for i, mine in enumerate(prefixes):
        near = {j for tok in mine for j in postings[tok] if j > i}
        yield {
            j
            for j in near
            if any(ta == tb and _scored(a, b, floor) >= floor for ta, a in forms[i] for tb, b in forms[j])
        }


def _duplicate_groups(
    buckets: dict[str, list[Entity]],
    resolver: DefaultResolver,
    schema: Schema | None,
    limit: int,
    stop: threading.Event,
) -> list[DuplicateEntityGroup]:
    """Score the pairs in each bucket and join the pairs that score into groups, until stop is set.

    A same-type pair is scored only when the two share a match key or a derived id, or may reach the similarity
    threshold (see _similar_later), the only pairs the resolver or a shared derived id can pair.

    @param buckets (dict[str, list[Entity]]): the entities under each type key and match key, in id order.
    @param resolver (DefaultResolver): the fuzzy resolver that scores each pair.
    @param schema (Schema | None): the active schema, for type compatibility.
    @param limit (int): the most groups to return.
    @param stop (threading.Event): set when the caller is gone; scoring then ends at the next pair.
    @return (list[DuplicateEntityGroup]): the groups, highest confidence first, then by id; empty once stopped.
    """
    compatible: dict[str, set[str]] = {}
    seen: set[tuple[str, str]] = set()
    parent: dict[str, str] = {}
    links: list[tuple[str, str, tuple[float, str]]] = []
    floor = resolver.threshold if resolver.fuzzy else math.inf
    for key, bucket in buckets.items():
        typed = key.startswith("type:")
        at = {ent.id: i for i, ent in enumerate(bucket)}
        similar = _similar_later(bucket, floor) if typed else None
        for i, a in enumerate(bucket):
            if not typed and a.type not in compatible:
                compatible[a.type] = compatible_types(a.type, schema)
            later = bucket[i + 1 :]
            if similar is not None:
                if stop.is_set():
                    return []
                keys = (_derived_key(a), *match_keys(a.name, a.aliases, a.external_ids))
                keyed = {at.get(e.id, -1) for k in keys for e in buckets[k]}
                later = [bucket[j] for j in sorted(next(similar) | {j for j in keyed if j > i})]
            for b in later:
                if not typed:
                    bkey = _ops.entity_type_key(b.type)
                    if bkey == _ops.entity_type_key(a.type) or bkey not in compatible[a.type] or (a.id, b.id) in seen:
                        continue
                    seen.add((a.id, b.id))
                if stop.is_set():
                    return []
                hit = resolver.score(a, b) or _derived_pair(a, b)
                if hit is not None:
                    links.append((a.id, b.id, hit))
                    ra, rb = _root(parent, a.id), _root(parent, b.id)
                    parent[max(ra, rb)] = min(ra, rb)
    members: dict[str, set[str]] = {}
    best: dict[str, tuple[float, str]] = {}
    for a_id, b_id, hit in links:
        root = _root(parent, a_id)
        members.setdefault(root, set()).update((a_id, b_id))
        if root not in best or _strength(hit) > _strength(best[root]):
            best[root] = hit
    groups = [
        DuplicateEntityGroup(entities=sorted(ids), confidence=best[root][0], reason=best[root][1])
        for root, ids in members.items()
    ]
    groups.sort(key=lambda g: (-g.confidence, g.entities[0]))
    return groups[:limit]


class LLMResolver:
    within_batch = True

    def __init__(
        self,
        llm: LLMArg,
        *,
        band: tuple[float, float] = _DEFAULT_BAND,
        max_questions: int = _MAX_QUESTIONS,
    ) -> None:
        """A resolver that asks the LLM a yes/no question for same-type names in a middle similarity band.

        Signals 1 to 3 and similarity at or above the band's top merge without asking; below the band's
        bottom nothing merges, so the LLM never merges an entity without a lexical candidate. Names whose digit runs
        or single-letter words differ, or whose words have no counterpart within the band's bottom, are never merged
        by similarity or asked about (see distinct_names).

        @param llm (LLMConfig | LLMClient): the LLM to ask.
        @param band (tuple[float, float]): the low and high similarity bounds; low <= score < high is asked.
        @param max_questions (int): the most LLM calls per candidate, highest similarity first.
        """
        client = resolve_llm(llm)
        if client is None:
            raise ValidationError("LLMResolver needs an LLM; pass an LLMConfig or an LLMClient", code="llm_required")
        if not isinstance(band, tuple | list) or len(band) != 2:
            raise ValidationError(f"band must be a (low, high) pair, got {band!r}")
        low, high = band
        _require_unit("band low", low, open_low=False)
        _require_unit("band high", high, open_low=True)
        if not low < high:
            raise ValidationError(f"band low must be below band high, got {band!r}")
        _ops._require_int("max_questions", max_questions)
        max_questions = int(max_questions)
        if max_questions < 1:
            raise ValidationError(f"max_questions must be >= 1, got {max_questions}", field="max_questions")
        self._llm = client
        self.band = (float(low), float(high))
        self.max_questions = max_questions
        self._lexical = DefaultResolver(fuzzy=True, threshold=high)

    async def resolve(self, candidate: EntityInput, existing: Sequence[Entity]) -> ResolutionDecision:
        """Decide lexically, then ask the LLM about same-type names in the band, highest similarity first.

        @param candidate (EntityInput): the candidate entity.
        @param existing (Sequence[Entity]): the type-compatible entities it may merge into.
        @return (ResolutionDecision): the decision, with reason "llm" when the LLM confirmed it.
        """
        decision = self._lexical.decide(candidate, existing)
        if decision.target_id is not None:
            return decision
        low, high = self.band
        ckey = _ops.entity_type_key(candidate.type)
        scored = [
            (name_similarity(candidate.name, ent.name), ent)
            for ent in existing
            if _ops.entity_type_key(ent.type) == ckey and not distinct_names(candidate.name, ent.name, low)
        ]
        band = sorted(((s, e) for s, e in scored if low <= s < high), key=lambda pair: (-pair[0], pair[1].id))
        for similarity, ent in band[: self.max_questions]:
            answer = await traced(
                "selfgraph.llm",
                llm_attributes("resolution", self._llm),
                self._llm.generate(system=_LLM_SYSTEM, user=_question(candidate, ent), output=SameEntity),
            )
            same = answer.get("same") if isinstance(answer, Mapping) else getattr(answer, "same", None)
            if type(same) is not bool:
                raise ExtractionError(
                    "LLM client returned an invalid result for the resolver: same must be a boolean",
                    code="invalid_llm_output",
                    field="same",
                )
            if same:
                return ResolutionDecision(
                    target_id=ent.id, confidence=similarity, reason="llm", matched=[candidate.name, ent.name]
                )
        return _no_match()


def _question(candidate: EntityInput, ent: Entity) -> str:
    """Render the yes/no question for one candidate and one existing entity.

    @param candidate (EntityInput): the candidate entity.
    @param ent (Entity): the existing entity.
    @return (str): the user prompt.
    """

    def describe(type_: str, name: str, aliases: Sequence[str]) -> str:
        extra = f" (also known as {', '.join(aliases)})" if aliases else ""
        return context_payload(f"{type_} {name!r}{extra}")

    return (
        f"Mention A: {describe(candidate.type, candidate.name, candidate.aliases)}\n"
        f"Mention B: {describe(ent.type, ent.name, ent.aliases)}\n"
        "Do A and B name the same entity?"
    )


def _require_unit(name: str, value: object, *, open_low: bool) -> None:
    """Validate a number lies in the unit interval, optionally excluding zero.

    @param name (str): the parameter name for the message.
    @param value (object): the value.
    @param open_low (bool): reject zero when True.
    @return (None): nothing; raises ValidationError when out of range.
    """
    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value):
        raise ValidationError(f"{name} must be a number, got {_ids.type_name(value)}", field=name.split()[0])
    if value > 1 or value < 0 or (open_low and value == 0):
        bounds = "(0, 1]" if open_low else "[0, 1]"
        raise ValidationError(f"{name} must be in {bounds}, got {value}", field=name.split()[0])


def require_resolver(value: object) -> None:
    """Reject a resolver argument that is neither a mode name nor an object with a resolve method.

    @param value (object): the resolver argument.
    @return (None): nothing; raises ValidationError on anything else.
    """
    if isinstance(value, str):
        _require_mode("resolver", value, get_args(ResolverMode))
        return
    if not callable(getattr(value, "resolve", None)):
        raise ValidationError(
            f"resolver must be 'exact', 'default', 'fuzzy', 'llm', or an EntityResolver, got {_ids.type_name(value)}",
            field="resolver",
        )


def as_resolver(value: object, llm: LLMClient | None) -> EntityResolver | None:
    """Turn a resolver argument into a resolver, or None for exact matching.

    @param value (object): "exact", "default", "fuzzy", "llm", or an EntityResolver.
    @param llm (LLMClient | None): the graph's LLM, needed for "llm".
    @return (EntityResolver | None): the resolver, or None for "exact".
    """
    require_resolver(value)
    if value == "exact":
        return None
    if value == "default":
        return DefaultResolver()
    if value == "fuzzy":
        return DefaultResolver(fuzzy=True)
    if value == "llm":
        if llm is None:
            raise needs_llm("resolver 'llm'")
        return LLMResolver(llm)
    return cast(EntityResolver, value)


def compatible_types(etype: str, schema: Schema | None) -> set[str]:
    """The case-folded entity type keys a type may merge with: itself, plus schema ancestors, descendants, and aliases.

    @param etype (str): the cleaned entity type.
    @param schema (Schema | None): the active schema.
    @return (set[str]): the compatible case-folded type keys.
    """
    out = {_ops.entity_type_key(etype)}
    if schema is None:
        return out
    index = _entity_index(schema)
    own = index.get(canonical_entity_type(etype, schema))
    if own is None:
        return out
    related = {t.name for t in _lineage(own, index)}
    for ent in schema.entities:
        if own.name in {t.name for t in _lineage(ent, index)}:
            related.add(ent.name)
    for ent in schema.entities:
        if ent.name in related:
            out.update(_ops.entity_type_key(n) for n in (ent.name, *ent.aliases))
    return out


@dataclass
class _Merge:
    absorbed_id: str
    survivor_id: str
    candidate: EntityInput
    decision: ResolutionDecision
    added_aliases: list[str] = field(default_factory=list)
    replaced_aliases: list[str] = field(default_factory=list)
    added_external_ids: list[str] = field(default_factory=list)
    added_properties: list[str] = field(default_factory=list)
    rewrites: list[MergeRewrite] = field(default_factory=list)

    def note(self, added: tuple[list[str], list[str], list[str], list[str]]) -> None:
        """Record the aliases, external id keys, and property keys a fold added to the survivor, and what it respelled.

        @param added (tuple[list[str], list[str], list[str], list[str]]): what _absorb_into returned.
        @return (None): nothing.
        """
        self.added_aliases += added[0]
        self.added_external_ids += added[1]
        self.added_properties += added[2]
        self.replaced_aliases += added[3]


@dataclass
class Resolution:
    facts: Extraction
    merges: list[_Merge] = field(default_factory=list)
    warnings: list[InsertWarning] = field(default_factory=list)
    via: dict[str, dict[str, None]] = field(default_factory=dict)
    entity_via: dict[str, dict[str, None]] = field(default_factory=dict)
    entity_stated: dict[str, dict[str, Any]] = field(default_factory=dict)
    held: list[tuple[MergeRewrite, list[EvidenceInput]]] = field(default_factory=list)
    bridges: list[tuple[str, str, str, float, str]] = field(default_factory=list)

    def statements(self, rel: RelationInput) -> list[str]:
        """The statements behind one resolved relation, for the evidence it records (see _ops.evidence_via).

        A relation the merges rewrote is recorded under the ids of those merges, so an unmerge moves exactly that
        evidence; one stated directly is recorded as direct. Inputs that resolve to the same relation with the same
        evidence write the same records, so each record lists all of their statements.

        @param rel (RelationInput): a relation of facts.
        @return (list[str]): the statements.
        """
        return list(self.via.get(_statement_key(rel), {_ops.DIRECT: None})) if self.via else [_ops.DIRECT]

    @property
    def changed(self) -> bool:
        """Report whether resolving merged or rewrote anything. @return (bool): False when the facts are the input's."""
        return bool(self.merges or self.via or self.entity_via or self.held or self.bridges)


def _statement_key(rel: RelationInput) -> str:
    return _dumps([_rid_of(rel), _dump(rel)])


def _view(ent: EntityInput, eid: str, etype: str, ename: str, at: datetime) -> Entity:
    """An in-memory entity for a batch input, so later candidates can match it.

    @param ent (EntityInput): the input.
    @param eid (str): its id.
    @param etype (str): its cleaned type.
    @param ename (str): its cleaned name.
    @param at (datetime): the insert time.
    @return (Entity): the view.
    """
    return Entity(
        id=eid,
        type=etype,
        name=ename,
        aliases=_ops._alias_list(ename, ent.aliases),
        external_ids=dict(ent.external_ids),
        properties=dict(ent.properties),
        created_at=at,
        updated_at=at,
    )


def _absorb_into(
    view: Entity, ent: EntityInput, ename: str, *, merge: bool = True
) -> tuple[list[str], list[str], list[str], list[str]]:
    """Fold an input into an in-memory view; a merge only fills keys the view lacks, so the survivor's values win.

    @param view (Entity): the target view, updated in place.
    @param ent (EntityInput): the input being folded in.
    @param ename (str): the input's cleaned name.
    @param merge (bool): fold as a merge (fill missing keys only) rather than as an upsert of the same id (input wins).
    @return (tuple[list[str], list[str], list[str], list[str]]): the aliases, external id keys, and property keys the
        view did not have, and its own aliases that a capitalized spelling replaced.
    """
    names = _ops._alias_list(view.name, [*view.aliases, ename, *ent.aliases])
    aliases = [f for f in names if f not in view.aliases]
    replaced = [f for f in view.aliases if f not in names]
    external = [k for k in ent.external_ids if k not in view.external_ids]
    props = [k for k, v in _ops._canon_props(ent.properties).items() if k not in view.properties and v is not None]
    view.aliases = names
    if merge:
        view.external_ids = {**view.external_ids, **{k: ent.external_ids[k] for k in external}}
        view.properties = {**view.properties, **{k: _ops._canon_props(ent.properties)[k] for k in props}}
    else:
        view.external_ids = {**view.external_ids, **ent.external_ids}
        view.properties = _ops._merge_props(view.properties, ent.properties)
    return aliases, external, props, replaced


_UNRECORDED = {"evidence", "certifications"}


def _dump(model: BaseModel, exclude: Iterable[str] = ()) -> dict[str, Any]:
    return model.model_dump(mode="json", exclude={*exclude, "warnings", "outcome"})


def _fold_absorbed(base: EntityInput, ent: EntityInput) -> EntityInput:
    """Fold a repeat of a merged candidate into the input recorded for it, as an upsert of the absorbed id would.

    @param base (EntityInput): the absorbed input recorded so far.
    @param ent (EntityInput): the repeated candidate.
    @return (EntityInput): the input unmerge restores, keeping the recorded name and taking the repeat's aliases,
        external ids, and properties.
    """
    return base.model_copy(
        update={
            "aliases": _ops._alias_list(base.name, [*base.aliases, *ent.aliases, ent.name]),
            "external_ids": {**base.external_ids, **ent.external_ids},
            "properties": _ops._merge_props(base.properties, ent.properties),
        }
    )


def _external_id_clash(incoming: Mapping[str, str], held: Mapping[str, str]) -> tuple[str, str, str] | None:
    """Find the first external id key the two sides give unequal values for.

    @param incoming (Mapping[str, str]): the arriving mention's external ids.
    @param held (Mapping[str, str]): the external ids already recorded for the entity.
    @return (tuple[str, str, str] | None): the clashing key with its held and incoming values, or None when none clash.
    """
    for key, value in incoming.items():
        if key in held and held[key] != value:
            return key, held[key], value
    return None


def _reject_external_id_clash(eid: str, index: int, clash: tuple[str, str, str]) -> NoReturn:
    """Refuse an upsert whose external ids disagree with the entity it would land on.

    @param eid (str): the entity id the conflicting mention derived.
    @param index (int): the mention's position in the insert's entity list.
    @param clash (tuple[str, str, str]): the clashing key with its held and incoming values.
    @raises ValidationError: always, with code external_id_conflict.
    """
    key, held, incoming = clash
    raise ValidationError(
        f"entity {eid!r} already has external id {key}={held!r}; this insert sets {key}={incoming!r}. "
        "External ids are stable handles, so these are not the same entity.",
        code="external_id_conflict",
        field=f"entities[{index}].external_ids.{key}",
    )


@lru_cache(maxsize=1 << 12)
def _overlap_needed(la: int, lb: int, floor: float) -> int | None:
    """The fewest shared characters two folded names of these lengths need for Jaro-Winkler to reach the floor.

    The bound takes no transpositions and the longest prefix bonus, so a pair sharing fewer characters scores below it.

    @param la (int): the first name's length in code points.
    @param lb (int): the second name's length in code points.
    @param floor (float): the similarity to reach.
    @return (int | None): the shared character count, or None when no pair of these lengths can reach the floor.
    """
    bonus = min(_PREFIX_LIMIT, la, lb) * _PREFIX_SCALE
    for shared in range(1, min(la, lb) + 1):
        jaro = (shared / la + shared / lb + 1) / 3
        if jaro + bonus * (1 - jaro) >= floor - _SCORE_SLACK:
            return shared
    return None


def _overlap_reaches(counts: Counter[str], other: Counter[str], need: int) -> bool:
    """Report whether the multiset overlap of two character counts reaches a bound, stopping as soon as it does.

    @param counts (Counter[str]): the candidate's character counts.
    @param other (Counter[str]): the indexed entity's character counts.
    @param need (int): the overlap to reach.
    @return (bool): True when the overlap is at least need.
    """
    total = 0
    for char, n in counts.items():
        total += min(n, other[char])
        if total >= need:
            return True
    return False


def _shortlist_floor(resolver: EntityResolver) -> float | None:
    """The lowest name similarity a built-in resolver acts on, so only entities that can reach it are offered.

    @param resolver (EntityResolver): the resolver.
    @return (float | None): the floor, infinity when it never scores similarity, or None for a resolver of the
        caller's own, which is offered every compatible entity.
    """
    if type(resolver) is LLMResolver:
        return resolver.band[0]
    if type(resolver) is DefaultResolver:
        return resolver.threshold if resolver.fuzzy else math.inf
    return None


class _Offers:
    def __init__(self, key: Callable[[str], str], similar: bool = True) -> None:
        """Index the stored and batch entities a candidate may merge into, by type, match key, word, and character.

        @param key (Callable[[str], str]): the batch's cached entity type key.
        @param similar (bool): False leaves out the word and character indexes, for a resolver that scores no names.
        """
        self._key = key
        self._similar_names = similar
        self.entities: dict[str, Entity] = {}
        self._types: dict[str, str] = {}
        self._pooled: set[str] = set()
        self._order: dict[str, int] = {}
        self._by_type: dict[str, list[str]] = {}
        self._by_key: dict[str, set[str]] = {}
        self._by_word: dict[tuple[str, str], set[str]] = {}
        self._by_char: dict[tuple[str, int, str, int], set[tuple[str, str]]] = {}
        self._lengths: dict[str, set[int]] = {}
        self._counts: dict[tuple[str, str], Counter[str]] = {}
        self._by_gate: dict[tuple[str, tuple[str, ...], tuple[str, ...]], set[tuple[str, str]]] = {}
        self._gate_letters: dict[tuple[str, str], tuple[str, ...]] = {}

    def add(self, ent: Entity, *, pooled: bool = False) -> None:
        """Index an entity, or index it again under the aliases and external ids a fold added to it.

        @param ent (Entity): the entity.
        @param pooled (bool): it is stored rather than earlier in the batch; read only on its first add.
        @return (None): nothing.
        """
        for match in match_keys(ent.name, ent.aliases, ent.external_ids):
            self._by_key.setdefault(match, set()).add(ent.id)
        if ent.id not in self.entities:
            self.entities[ent.id] = ent
            self._types[ent.id] = self._key(ent.type)
            self._order[ent.id] = len(self._order)
            if pooled:
                self._pooled.add(ent.id)
            self._by_type.setdefault(self._types[ent.id], []).append(ent.id)
        if not self._similar_names:
            return
        tkey = self._types[ent.id]
        for surface in (ent.name, *ent.aliases):
            if (ent.id, surface) in self._counts:
                continue
            _, counts, _, words = _surface(surface)
            for word in words:
                self._by_word.setdefault((tkey, word), set()).add(ent.id)
            digits, letters, suffixes = _distinguisher_tuple(surface)
            self._by_gate.setdefault((tkey, digits, suffixes), set()).add((ent.id, surface))
            self._gate_letters[(ent.id, surface)] = letters
            self._counts[(ent.id, surface)] = counts
            length = counts.total()
            self._lengths.setdefault(tkey, set()).add(length)
            for char, n in counts.items() or [("", 1)]:
                for nth in range(1, n + 1):
                    self._by_char.setdefault((tkey, length, char, nth), set()).add((ent.id, surface))

    def _similar(self, name: str, tkey: str, floor: float, gate: bool = False) -> set[str]:
        """The entities of one type whose name or an alias can reach the floor in similarity to a name.

        Token Jaccard needs a shared word, and Jaro-Winkler needs enough shared characters (see _overlap_needed), so
        an entity with neither is left out. With gate set, entities whose distinguishing tokens differ are left out
        too: the default resolver's distinct_names rejects them before it ever scores similarity.

        @param name (str): the candidate's name.
        @param tkey (str): the type key.
        @param floor (float): the similarity to reach.
        @param gate (bool): also require equal distinguishing tokens, as the default fuzzy resolver does.
        @return (set[str]): the entity ids, a superset of those that reach the floor.
        """
        if floor > 1:
            return set()
        allowed: set[str] | None = None
        if gate:
            digits, letters, suffixes = _distinguisher_tuple(name)
            allowed = {
                eid
                for eid, surface in self._by_gate.get((tkey, digits, suffixes), ())
                if not letters
                or not self._gate_letters[(eid, surface)]
                or self._gate_letters[(eid, surface)] == letters
            }
            if not allowed:
                return set()
        _, counts, _, words = _surface(name)
        if floor <= 0:
            out = set(self._by_type.get(tkey, ()))
            return out & allowed if allowed is not None else out
        if allowed is not None and len(allowed) <= _GATE_SCAN_LIMIT:
            out = set()
            for eid in allowed:
                if any(eid in self._by_word.get((tkey, w), ()) for w in words):
                    out.add(eid)
                    continue
                ent = self.entities[eid]
                for surface in (ent.name, *ent.aliases):
                    other_counts = self._counts.get((eid, surface))
                    if other_counts is None:
                        continue
                    other = other_counts.total()
                    if not other and not counts.total():
                        out.add(eid)
                        break
                    need = _overlap_needed(counts.total(), other, floor) if other else None
                    if need is not None and _overlap_reaches(counts, other_counts, need):
                        out.add(eid)
                        break
            return out
        out = set().union(*(self._by_word.get((tkey, w), ()) for w in words))
        length = counts.total()
        if not length:
            out |= {eid for eid, _ in self._by_char.get((tkey, 0, "", 1), ())}
        else:
            held = [(char, nth) for char, n in counts.items() for nth in range(1, n + 1)]
            for other in self._lengths.get(tkey, ()):
                need = _overlap_needed(length, other, floor) if other else None
                if need is None:
                    continue
                postings = [self._by_char.get((tkey, other, *tok), set()) for tok in held]
                seen: set[tuple[str, str]] = set()
                for posting in sorted(postings, key=len)[: length - need + 1]:
                    for surface in posting - seen:
                        seen.add(surface)
                        if _overlap_reaches(counts, self._counts[surface], need):
                            out.add(surface[0])
        return out & allowed if allowed is not None else out

    def offer(
        self,
        ent: EntityInput,
        compatible: set[str],
        fallback: bool,
        within: bool,
        floor: float | None,
        gate: bool = False,
    ) -> list[Entity]:
        """The entities offered to the resolver for one candidate: stored ones in id order, then batch ones.

        A built-in resolver gets only the entities that share a match key with the candidate or whose name can reach
        its similarity floor, the only ones it can choose; a resolver of the caller's own gets every compatible one.

        @param ent (EntityInput): the candidate.
        @param compatible (set[str]): the type keys it may merge with.
        @param fallback (bool): it has the fallback type, so a surface match of any type is offered too.
        @param within (bool): batch entities of a compatible type are offered.
        @param floor (float | None): the resolver's similarity floor, or None to offer every compatible entity.
        @param gate (bool): also require equal distinguishing tokens in the similarity shortlist.
        @return (list[Entity]): the offered entities.
        """
        ids = set().union(*(self._by_key.get(k, ()) for k in match_keys(ent.name, ent.aliases, ent.external_ids)))
        if floor is None:
            for tkey in compatible:
                ids.update(self._by_type.get(tkey, ()))
        else:
            for name in (ent.name, *ent.aliases):
                ids |= self._similar(name, self._key(ent.type), floor, gate)

        def eligible(eid: str) -> bool:
            e, tkey = self.entities[eid], self._types[eid]
            if eid in self._pooled:
                return tkey in compatible or (fallback and _surface_match(ent, e))
            return (tkey in compatible and within) or (fallback and tkey not in compatible and _surface_match(ent, e))

        pooled = sorted(i for i in ids if i in self._pooled)
        batch = sorted((i for i in ids if i not in self._pooled), key=self._order.__getitem__)
        return [self.entities[i] for i in (*pooled, *batch) if eligible(i)]


async def plan_resolution(
    runner: GraphPrimitives,
    ns: str,
    facts: Extraction,
    resolver: EntityResolver,
    schema: Schema | None,
    created_at: datetime,
) -> Resolution:
    """Resolve each new entity without an explicit id against compatible stored and batch entities, and rewrite refs.

    A stored placeholder is never a candidate, since its name is read from its id: only an entity with that very id
    fills it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param facts (Extraction): the validated facts.
    @param resolver (EntityResolver): the resolver.
    @param schema (Schema | None): the active schema, for parent-closure type compatibility.
    @param created_at (datetime): the insert time.
    @return (Resolution): the rewritten facts, the merges it carries, and merge_self_loop warnings.
    """
    if all(ent.id is not None and not ent.external_ids for ent in facts.entities):
        return Resolution(facts)
    key = _type_key
    compatible_of = lru_cache(maxsize=None)(partial(compatible_types, schema=schema))
    keyed = []
    locked: list[str] = []
    for ent in facts.entities:
        await _ops.take_turn()
        etype, ename = _ops._clean_text(ent.type), _ops._clean_text(ent.name)
        keyed.append((ent, ent.id or _ids.entity_id(etype, ename), etype, ename))
        if ent.id is None:
            locked.extend(match_keys(ent.name, ent.aliases, ent.external_ids))
    await _ops.lock_keys(runner, ns, locked)
    found = await _ops._nodes_by_id(runner, ns, L_ENTITY, _ops._dedup_list(eid for _, eid, _, _ in keyed))
    stored = set(found)
    for index, (ent, eid, _, _) in enumerate(keyed):
        if eid in found:
            clash = _external_id_clash(ent.external_ids, decode_entity(found[eid]).external_ids)
            if clash is not None:
                _reject_external_id_clash(eid, index, clash)
    candidate_types = {etype for ent, eid, etype, _ in keyed if ent.id is None and eid not in stored}
    if not candidate_types:
        return Resolution(facts)
    wanted: set[str] = set()
    for etype in candidate_types:
        wanted |= compatible_of(etype)
    fallback_forms = frozenset().union(
        *(_forms(ent) for ent, _, etype, _ in keyed if key(etype) == _FALLBACK_KEY and ent.id is None)
    )
    named = {eid for _, eid, _, _ in keyed}

    def keep(props: dict[str, Any]) -> bool:
        if props["id"] in named:
            return True
        if props.get("placeholder"):
            return False
        if key(props["type"]) in wanted:
            return True
        return not fallback_forms.isdisjoint(
            _folded_forms(props["name"], _mergeable_aliases(props.get("aliases") or ()))
        )

    async def candidates() -> AsyncIterator[list[dict[str, Any]]]:
        lookup = getattr(runner, "entities_matching", None)
        if lookup is not None and type(resolver) is DefaultResolver and not resolver.fuzzy:
            new = [ent for ent, eid, _, _ in keyed if ent.id is None and eid not in stored]
            keys = frozenset().union(*(match_keys(ent.name, ent.aliases, ent.external_ids) for ent in new))
            yield [*found.values(), *await lookup(ns, keys)]
            return
        async for rows in _ops.scan_nodes(runner, ns, L_ENTITY):
            yield rows

    pool: dict[str, Entity] = {}
    async for rows in candidates():
        for ent in map(decode_entity, filter(keep, rows)):
            pool[ent.id] = ent
    floor = _shortlist_floor(resolver)
    offers = _Offers(key, similar=floor != math.inf)
    for ent in pool.values():
        await _ops.take_turn()
        offers.add(ent, pooled=True)

    within = bool(getattr(resolver, "within_batch", True))
    linking = isinstance(resolver, DefaultResolver) and resolver.fuzzy
    bridges: list[tuple[str, str, str, float, str]] = []
    batch: dict[str, Entity] = {}
    mapping: dict[str, str] = {}
    merges: dict[str, _Merge] = {}
    entities: list[EntityInput] = list(facts.entities)
    redirected: dict[int, str] = {}
    for i in sorted(range(len(keyed)), key=lambda i: key(keyed[i][2]) == _FALLBACK_KEY):
        await _ops.take_turn()
        ent, eid, etype, ename = keyed[i]
        if eid in mapping:
            merge = merges[eid]
            target = pool.get(merge.survivor_id) or batch[merge.survivor_id]
            clash = _external_id_clash(ent.external_ids, target.external_ids)
            if clash is not None:
                _reject_external_id_clash(eid, i, clash)
            merge.note(_absorb_into(target, ent, ename))
            offers.add(target)
            merge.candidate = _fold_absorbed(merge.candidate, ent)
            entities[i] = _redirect(ent, target)
            redirected[i] = _ids.entity_merge_id(target.id, eid)
            continue
        if ent.id is not None or eid in stored or eid in batch:
            view = pool.get(eid) or batch.get(eid)
            if view is not None:
                clash = _external_id_clash(ent.external_ids, view.external_ids)
                if clash is not None:
                    _reject_external_id_clash(eid, i, clash)
                _absorb_into(view, ent, ename, merge=False)
                offers.add(view)
            elif ent.id is not None and eid not in stored:
                batch[eid] = _view(ent, eid, etype, ename, created_at)
                offers.add(batch[eid])
            continue
        existing = offers.offer(
            ent,
            compatible_of(etype),
            key(etype) == _FALLBACK_KEY,
            within,
            floor,
            gate=type(resolver) is DefaultResolver and resolver.fuzzy,
        )
        decision = await resolver.resolve(ent, existing)
        if not isinstance(decision, ResolutionDecision):
            raise ValidationError(
                f"a resolver must return a ResolutionDecision, got {_ids.type_name(decision)}",
                code="invalid_resolver_decision",
            )
        if decision.target_id is None:
            batch[eid] = _view(ent, eid, etype, ename, created_at)
            offers.add(batch[eid])
            continue
        for name in ("confidence", "reason"):
            if getattr(decision, name) is None:
                raise ValidationError(
                    f"resolver decision merging {eid!r} into {decision.target_id!r} is missing {name}; "
                    "a decision with a target_id needs confidence and reason",
                    code="invalid_resolver_decision",
                )
        target = next((e for e in existing if e.id == decision.target_id), None)
        if target is None:
            raise ValidationError(
                f"resolver chose {decision.target_id!r} for {eid!r}, "
                "which is not one of the compatible entities it was offered",
                code="invalid_resolver_decision",
            )
        if linking:
            bridges += [
                (eid, target.id, other, confidence, reason)
                for confidence, other, reason in resolver.matches(ent, existing)
                if other != target.id and key(offers.entities[other].type) == key(target.type)
            ]
        mapping[eid] = target.id
        merges[eid] = _Merge(eid, target.id, ent, decision)
        merges[eid].note(_absorb_into(target, ent, ename))
        offers.add(target)
        entities[i] = _redirect(ent, target)
        redirected[i] = _ids.entity_merge_id(target.id, eid)
    if not mapping:
        return Resolution(facts)
    entity_via: dict[str, dict[str, None]] = {}
    entity_stated: dict[str, dict[str, Any]] = {}
    merge = _ops._merge_props if facts.exported_at is None else _ops._overlay_props
    for i, (ent, eid, _, ename) in enumerate(keyed):
        target, statement = (cast(str, entities[i].id), redirected[i]) if i in redirected else (eid, _ops.DIRECT)
        entity_via.setdefault(target, {})[statement] = None
        stated, took = merge(None, ent.properties), _ops._canon_props(entities[i].properties)
        refused = {k: "" for k, v in stated.items() if k in took and not _ops._json_equal(took[k], v)}
        said = {"properties": stated, "aliases": [*ent.aliases, ename], "again": refused}
        entity_stated[target] = _ops._add_values(entity_stated.get(target, {}), said)
    warnings: list[InsertWarning] = []
    via: dict[str, dict[str, None]] = {}
    held: list[tuple[MergeRewrite, list[EvidenceInput]]] = []
    rewritten = await _rewrite_refs(runner, ns, facts, mapping, merges, warnings, via, held)
    return Resolution(
        rewritten.model_copy(update={"entities": entities}),
        list(merges.values()),
        warnings,
        via,
        entity_via,
        entity_stated,
        held,
        bridges,
    )


def trim_resolution(resolution: Resolution, kept: Extraction) -> Resolution:
    """Drop planned merges and rewrites whose survivor or rewritten item was removed by drop_off_schema.

    @param resolution (Resolution): the planned resolution before schema dropping.
    @param kept (Extraction): the facts kept after drop_off_schema.
    @return (Resolution): the resolution aligned to kept.
    """
    entities = {ent.id or _ids.entity_id(ent.type, ent.name) for ent in kept.entities}
    kept_by_kind = {
        "relation": {_rid_of(rel) for rel in kept.relations},
        "preference": {
            p.id or _ids.preference_id(p.subject_entity, p.stance, p.key, p.value_entity) for p in kept.preferences
        },
        "decision": {d.id or _ids.decision_id(d.actor_entity, d.title) for d in kept.decisions},
    }
    merges = []
    for merge in resolution.merges:
        if merge.survivor_id not in entities:
            continue
        merge.rewrites = [r for r in merge.rewrites if r.dropped or r.id in kept_by_kind[r.kind]]
        merges.append(merge)
    warnings = [w for w in resolution.warnings if any(f"join {eid} to itself" in w.message for eid in entities)]
    candidates = {merge.absorbed_id for merge in merges}
    bridges = [bridge for bridge in resolution.bridges if bridge[0] in candidates]
    return Resolution(
        kept,
        merges,
        warnings,
        resolution.via,
        resolution.entity_via,
        resolution.entity_stated,
        resolution.held,
        bridges,
    )


def _rid_of(rel: RelationInput) -> str:
    """The id of a relation input, derived from its endpoints and type when it has none.

    @param rel (RelationInput): the relation.
    @return (str): the relation id.
    """
    return rel.id or _ids.relation_id(rel.from_entity, rel.type, rel.to_entity)


def _redirect(ent: EntityInput, target: Entity) -> EntityInput:
    """The input that folds a merged candidate into its target through the normal upsert alias path.

    @param ent (EntityInput): the candidate, already folded into the target view.
    @param target (Entity): the target view, whose values win for every key the candidate shares with it.
    @return (EntityInput): an input with the target's id, name, and type, the candidate's surface forms as aliases,
        and the target's values for the candidate's external id and property keys.
    """
    return EntityInput(
        id=target.id,
        type=target.type,
        name=target.name,
        aliases=[*ent.aliases, ent.name],
        external_ids={k: target.external_ids[k] for k in ent.external_ids},
        properties={k: target.properties[k] for k in ent.properties if k in target.properties},
    )


async def _rewrite_refs(
    runner: GraphPrimitives,
    ns: str,
    facts: Extraction,
    mapping: dict[str, str],
    merges: dict[str, _Merge],
    warnings: list[InsertWarning],
    via: dict[str, dict[str, None]],
    held: list[tuple[MergeRewrite, list[EvidenceInput]]],
    survivor_wins: bool = False,
    gone: Collection[str] = (),
    moved: Mapping[str, str] | None = None,
) -> Extraction:
    """Point every reference to a merged candidate at its target and record each rewrite on the merges it involves.

    A relation between two different entities that the merge would join into a self-loop is dropped, with a
    merge_self_loop warning; its rewrite is still recorded, marked dropped, so unmerging restores it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param facts (Extraction): the facts.
    @param mapping (dict[str, str]): candidate id to target id.
    @param merges (dict[str, _Merge]): the merges by candidate id.
    @param warnings (list[InsertWarning]): receives one merge_self_loop warning per dropped relation.
    @param via (dict[str, dict[str, None]]): receives each written relation's statements (see Resolution.statements).
    @param held (list[tuple[MergeRewrite, list[EvidenceInput]]]): receives each dropped rewrite with the evidence its
        relation stated, which save_merges completes with the insert's source evidence.
    @param survivor_wins (bool): a moved relation keeps the properties the target's current relation already has, and
        a moved preference or decision the target already has keeps the target's values.
    @param gone (Collection[str]): the relation, preference, and decision ids the merge deletes, read as not stored.
    @param moved (Mapping[str, str] | None): the ids of the retired relations the merge moves, each to its new id, so
        the decision steps that name them follow.
    @return (Extraction): the facts with rewritten relations, preferences, and decisions.
    """

    def m(eid: str | None) -> str | None:
        return mapping.get(eid, eid) if eid is not None else None

    def note(rewrite: MergeRewrite, refs: set[str]) -> None:
        for eid in sorted(refs & mapping.keys()):
            merges[eid].rewrites.append(rewrite)

    touched = [rel.from_entity in mapping or rel.to_entity in mapping for rel in facts.relations]
    kept_rids = {_rid_of(rel) for rel, hit in zip(facts.relations, touched, strict=True) if not hit}
    rel_map = dict(moved or {})
    rel_refs = {rid: set(mapping) for rid in rel_map}
    dropped: set[str] = set()
    relations = []
    for rel, hit in zip(facts.relations, touched, strict=True):
        if not hit:
            via.setdefault(_statement_key(rel), {})[_ops.DIRECT] = None
            relations.append(rel)
            continue
        new = rel.model_copy(update={"from_entity": m(rel.from_entity), "to_entity": m(rel.to_entity)})
        old_id, new_id = _rid_of(rel), _rid_of(new)
        current = await _ops.get_relation_current(runner, ns, new_id) if survivor_wins and new_id not in gone else None
        if current is not None:
            new = new.model_copy(update={"properties": {**new.properties, **current.properties}})
        refs = {rel.from_entity, rel.to_entity}
        rel_refs[old_id] = refs
        existed = new_id in kept_rids or (new_id not in gone and await _ops.relation_exists(runner, ns, new_id))
        original, rewritten = _dump(rel, exclude=_UNRECORDED), _dump(new, exclude=_UNRECORDED)
        loop = new.from_entity == new.to_entity and rel.from_entity != rel.to_entity
        rewrite = MergeRewrite(
            kind="relation", id=new_id, original=original, rewritten=rewritten, existed=existed, dropped=loop
        )
        note(rewrite, refs)
        if loop:
            held.append((rewrite, rel.evidence))
            dropped.add(old_id)
            warnings.append(
                InsertWarning(
                    code="merge_self_loop",
                    message=f"relation {old_id} ({rel.from_entity} -{rel.type}-> {rel.to_entity}) would join "
                    f"{new.from_entity} to itself after a merge and was dropped; unmerging restores it",
                )
            )
            continue
        rel_map[old_id] = new_id
        merge_ids = (_ids.entity_merge_id(mapping[eid], eid) for eid in refs & mapping.keys())
        via.setdefault(_statement_key(new), {})[_ops.via_of(merge_ids)] = None
        relations.append(new)

    preferences = []
    for pref in facts.preferences:
        refs = {pref.subject_entity, pref.value_entity, *([pref.about_entity] if pref.about_entity else [])}
        if not refs & mapping.keys():
            preferences.append(pref)
            continue
        new = pref.model_copy(
            update={
                "subject_entity": m(pref.subject_entity),
                "value_entity": m(pref.value_entity),
                "about_entity": m(pref.about_entity),
            }
        )
        new_id = new.id or _ids.preference_id(new.subject_entity, new.stance, new.key, new.value_entity)
        kept = await _ops.get_preference(runner, ns, new_id) if survivor_wins and new_id not in gone else None
        if kept is not None:
            new = new.model_copy(
                update=kept.model_dump(include={"about_entity", "strength", "properties", "event_time"})
            )
        existed = new_id not in gone and await _ops.preference_exists(runner, ns, new_id)
        note(
            MergeRewrite(kind="preference", id=new_id, original=_dump(pref), rewritten=_dump(new), existed=existed),
            refs,
        )
        preferences.append(new)

    decisions = []
    for dec in facts.decisions:
        refs = {r for r in (dec.actor_entity, dec.outcome_entity, *dec.alternative_entities) if r is not None}
        for step in dec.steps:
            refs |= rel_refs.get(step, set())
        if not refs & mapping.keys():
            decisions.append(dec)
            continue
        new = dec.model_copy(
            update={
                "actor_entity": m(dec.actor_entity),
                "outcome_entity": m(dec.outcome_entity),
                "alternative_entities": [m(a) for a in dec.alternative_entities],
                "steps": [rel_map.get(s, s) for s in dec.steps if s not in dropped],
            }
        )
        new_id = new.id or _ids.decision_id(new.actor_entity, new.title)
        trace = await _ops.get_trace(runner, ns, new_id) if survivor_wins and new_id not in gone else None
        if trace is not None:
            fields = {"summary", "rationale", "outcome_entity", "alternative_entities", "status", "event_time"}
            steps = [s.relation_id for s in trace.steps]
            new = new.model_copy(update={**trace.model_dump(include=fields), "steps": steps})
        existed = new_id not in gone and await runner.node_exists(ns, L_TRACE, new_id)
        note(MergeRewrite(kind="decision", id=new_id, original=_dump(dec), rewritten=_dump(new), existed=existed), refs)
        decisions.append(new)
    return facts.model_copy(update={"relations": relations, "preferences": preferences, "decisions": decisions})


def _encode_merge(ns: str, rec: MergeRecord) -> dict[str, Any]:
    """The merge record node, without its sources and rewrites, which live in EntityMergeEntry rows.

    @param ns (str): namespace.
    @param rec (MergeRecord): the record.
    @return (dict[str, Any]): the node properties.
    """
    return {
        "id": rec.id,
        "ns": ns,
        "survivor_id": rec.survivor_id,
        "absorbed_id": rec.absorbed_id,
        "reason": rec.reason,
        "confidence": rec.confidence,
        "matched_json": _dumps(rec.matched),
        "note": rec.note,
        "actor": rec.actor,
        "source_id": rec.source_id,
        "absorbed_json": _dumps(rec.absorbed),
        "added_aliases_json": _dumps(rec.added_aliases),
        "replaced_aliases_json": _dumps(rec.replaced_aliases),
        "added_external_ids_json": _dumps(rec.added_external_ids),
        "added_properties_json": _dumps(rec.added_properties),
        "source_entries": len(rec.source_ids),
        "rewrite_entries": len(rec.rewrites),
        "created_at": to_iso(rec.created_at),
        "reverted_at": to_iso(rec.reverted_at),
    }


def _entry_rows(ns: str, rec: MergeRecord) -> dict[str, dict[str, Any]]:
    """One row per source and per rewrite of a merge record, keyed by a position that never moves.

    @param ns (str): namespace.
    @param rec (MergeRecord): the record.
    @return (dict[str, dict[str, Any]]): the entry node properties by entry id.
    """
    rows = {}
    for kind, values in (("source", rec.source_ids), ("rewrite", [_dump(r) for r in rec.rewrites])):
        for seq, value in enumerate(values):
            eid = _ids.merge_entry_id(rec.id, kind, seq)
            rows[eid] = {"id": eid, "ns": ns, "merge_id": rec.id, "kind": kind, "seq": seq, "value_json": _dumps(value)}
    return rows


async def _load_entries(
    runner: GraphPrimitives, ns: str, records: list[dict[str, Any]]
) -> dict[str, list[dict[str, Any]]]:
    """Read the source and rewrite rows of some stored merge records, by id from the counts each record keeps.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param records (list[dict[str, Any]]): the stored merge record nodes.
    @return (dict[str, list[dict[str, Any]]]): each record's entry rows, in no particular order.
    """
    found: dict[str, list[dict[str, Any]]] = {props["id"]: [] for props in records}
    wanted = [
        _ids.merge_entry_id(props["id"], kind, seq)
        for props in records
        for kind in ("source", "rewrite")
        for seq in range(int(props.get(f"{kind}_entries") or 0))
    ]
    for row in (await _ops._nodes_by_id(runner, ns, L_MERGE_ENTRY, wanted)).values():
        found[row["merge_id"]].append(row)
    return found


def _decode_merge(props: dict[str, Any], entries: Sequence[dict[str, Any]] = ()) -> MergeRecord:
    """Rebuild a merge record from its node and entry rows.

    @param props (dict[str, Any]): the record node.
    @param entries (Sequence[dict[str, Any]]): its EntityMergeEntry rows.
    @return (MergeRecord): the record.
    """
    listed: dict[str, list[Any]] = {"source": [], "rewrite": []}
    for row in sorted(entries, key=lambda r: int(r["seq"])):
        value = _stored_json(row, "value_json", None)
        if row["kind"] == "source" and not isinstance(value, str):
            raise stored_data_error(row, "value_json", "a string")
        if row["kind"] == "rewrite" and not isinstance(value, dict):
            raise stored_data_error(row, "value_json", "a JSON object")
        listed[row["kind"]].append(value)
    return MergeRecord(
        id=props["id"],
        survivor_id=props["survivor_id"],
        absorbed_id=props["absorbed_id"],
        absorbed=_stored_json(props, "absorbed_json", {}, dict),
        reason=props.get("reason") or "",
        confidence=float(props.get("confidence") or 0.0),
        matched=_stored_json(props, "matched_json", [], list),
        note=props.get("note"),
        actor=props.get("actor"),
        source_id=props.get("source_id"),
        source_ids=listed["source"],
        added_aliases=_stored_json(props, "added_aliases_json", [], list),
        replaced_aliases=_stored_json(props, "replaced_aliases_json", [], list),
        added_external_ids=_stored_json(props, "added_external_ids_json", [], list),
        added_properties=_stored_json(props, "added_properties_json", [], list),
        rewrites=listed["rewrite"],
        created_at=from_iso(props["created_at"]),
        reverted_at=from_iso(props.get("reverted_at")),
    )


async def _write_merges(
    runner: GraphPrimitives,
    ns: str,
    records: list[MergeRecord],
    stored: dict[str, list[dict[str, Any]]],
    moves: Mapping[str, str | None] | None = None,
) -> None:
    """Write merge records, rewriting only the entry rows that are new or changed, so a repeat costs its own rows.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param records (list[MergeRecord]): the records to store.
    @param stored (dict[str, list[dict[str, Any]]]): each already stored record's entry rows, by id.
    @param moves (Mapping[str, str | None] | None): the move_id of the merge that writes or wrote each record, by id.
    @return (None): nothing.
    """
    nodes, entries = [], []
    for rec in records:
        rows = stored.get(rec.id, [])
        attempt = (moves or {}).get(rec.id)
        nodes.append((rec.id, {**_encode_merge(ns, rec), **({"move_id": attempt} if attempt else {})}))
        have = {row["id"]: row.get("value_json") for row in rows}
        entries += [(eid, row) for eid, row in _entry_rows(ns, rec).items() if have.get(eid) != row["value_json"]]
    await _ops._precheck_nodes(runner, ns, L_MERGE_ENTRY, entries)
    await _ops._precheck_nodes(runner, ns, L_MERGE, nodes)
    if entries:
        await runner.upsert_nodes(ns, L_MERGE_ENTRY, entries)
    await runner.upsert_nodes(ns, L_MERGE, nodes)


def _rewrite_key(rw: MergeRewrite) -> tuple[Any, ...]:
    """Key a rewrite by what it points at and by its original, so a repeated merge keeps each distinct original.

    Two statements a merge redirects onto one object each need undoing to their own endpoints, while a repeat of
    the same statement is the same rewrite.

    @param rw (MergeRewrite): the recorded rewrite.
    @return (tuple[Any, ...]): its deduplication key.
    """
    if rw.kind == "relation":
        original: str = _rid_of(RelationInput.model_validate(rw.original))
    elif rw.kind == "preference":
        pref = PreferenceInput.model_validate(rw.original)
        original = pref.id or _ids.preference_id(pref.subject_entity, pref.stance, pref.key, pref.value_entity)
    else:
        dec = DecisionTraceInput.model_validate(rw.original)
        original = dec.id or _ids.decision_id(dec.actor_entity, dec.title)
    return (rw.kind, rw.id, original)


def _fold_rewrites(prev: list[MergeRewrite], fresh: list[MergeRewrite]) -> list[MergeRewrite]:
    """Add the rewrites a repeat of a merge brings, and the evidence it gives a relation or decision already recorded.

    @param prev (list[MergeRewrite]): the rewrites recorded so far.
    @param fresh (list[MergeRewrite]): the repeat's rewrites.
    @return (list[MergeRewrite]): the rewrites to record.
    """
    where = {_rewrite_key(r): i for i, r in enumerate(prev)}
    out = list(prev)
    for rw in fresh:
        i = where.get(_rewrite_key(rw))
        if i is None:
            out.append(rw)
        elif rw.dropped or rw.kind == "decision":
            pairs = [*_evidence_with_via(out[i]), *_evidence_with_via(rw)]
            kept = {_dumps(_dump(ev)): (ev, via) for ev, via in pairs}
            vias = [via for _, via in kept.values()]
            out[i] = out[i].model_copy(
                update={
                    "evidence": [ev for ev, _ in kept.values()],
                    "evidence_via": vias if any(v != [_ops.DIRECT] for v in vias) else [],
                }
            )
    return out


async def candidate_marks(runner: GraphPrimitives, ns: str, resolution: Resolution) -> dict[str, dict[str, Any]]:
    """The alias marks a sourced insert's merges give: an alias of a merged input is from the source, unless the entity
    of a merge already in effect had it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param resolution (Resolution): the planned merges.
    @return (dict[str, dict[str, Any]]): the marks (see _ops.alias_marks) by survivor id.
    """
    keyed = {_ids.entity_merge_id(m.survivor_id, m.absorbed_id): m for m in resolution.merges}
    stored = await _ops._nodes_by_id(runner, ns, L_MERGE, list(keyed)) if keyed else {}
    marks: dict[str, dict[str, Any]] = {}
    for mid, merge in keyed.items():
        live = mid in stored and stored[mid].get("reverted_at") is None
        had = _stored_json(stored[mid], "absorbed_json", {}, dict).get("aliases") or [] if live else []
        if own := sorted(_ops._folded(merge.candidate.aliases) - _ops._folded(had)):
            marks.setdefault(merge.survivor_id, {"merged": {}})["merged"][mid] = {"own": own}
    return marks


def _evidence_with_via(rw: MergeRewrite) -> list[tuple[Evidence, list[str]]]:
    """Each evidence record of a dropped rewrite with the via entries it held, direct when none were recorded.

    @param rw (MergeRewrite): the dropped rewrite.
    @return (list[tuple[Evidence, list[str]]]): the records with their entries.
    """
    return list(zip(rw.evidence, rw.evidence_via or [[_ops.DIRECT]] * len(rw.evidence), strict=True))


def _without_hand(rec: MergeRecord) -> MergeRecord:
    """A merge record as reads return it: without the hidden rows of a write that named no source (see _ops.is_hand),
    which stay stored because unmerge restores them.

    @param rec (MergeRecord): the stored record.
    @return (MergeRecord): the record to return.
    """
    rewrites = []
    for rw in rec.rewrites:
        kept = [
            (ev, via) for ev, via in _evidence_with_via(rw) if not _ops.is_hand({"source_version": ev.source_version})
        ]
        if len(kept) < len(rw.evidence):
            vias = [via for _, via in kept] if any(via != [_ops.DIRECT] for _, via in kept) else []
            rw = rw.model_copy(update={"evidence": [ev for ev, _ in kept], "evidence_via": vias})
        rewrites.append(rw)
    return rec.model_copy(update={"rewrites": rewrites})


def note_decision_evidence(resolution: Resolution, stated: Collection[str], evidence: Sequence[Evidence]) -> None:
    """Keep who stated each decision a merge moves onto another id, so unmerge gives the restored decision its evidence.

    @param resolution (Resolution): the planned merges, whose rewrites receive the evidence.
    @param stated (Collection[str]): the ids of the decisions the insert wrote.
    @param evidence (Sequence[Evidence]): the evidence they were stated with.
    @return (None): nothing.
    """
    for rw in (rw for merge in resolution.merges for rw in merge.rewrites if rw.kind == "decision"):
        if rw.id in stated and _rewrite_key(rw)[2] != rw.id:
            rw.evidence = list(evidence)


async def _copy_decision_evidence(runner: GraphPrimitives, ns: str, rw: MergeRewrite, tid: str, at: datetime) -> None:
    """Give a decision an unmerge restores beside the survivor's the evidence that stated it and is still stored.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rw (MergeRewrite): the decision's rewrite.
    @param tid (str): the id of the decision restored from it, not stored yet.
    @param at (datetime): the unmerge's timestamp, for the record of a hand write that had none.
    @return (None): nothing.
    """
    stored = {row["id"]: row for row in await _evidence_rows(runner, ns, rw.id)}
    said = [encode_evidence_props(ns=ns, id="", target_id=rw.id, evidence=ev) for ev in rw.evidence]
    found = [row for one in said if (row := stored.get(evidence_at(one, rw.id)[0])) is not None]
    if all(_ops.is_hand(row) for row in found):
        return
    found += [{**one, "created_at": to_iso(at)} for one in said if one["source_version"] == _ops.HAND.source_version]
    fresh: dict[str, dict[str, Any]] = {}
    for row in found:
        fresh.setdefault(*evidence_at(row, tid))
    await runner.upsert_nodes(ns, L_EVIDENCE, await _ops.join_said(runner, ns, list(fresh.items())))


async def save_merges(
    runner: GraphPrimitives,
    ns: str,
    resolution: Resolution,
    *,
    source_id: str | None,
    source_version: str | None,
    evidence: list[Evidence],
    created_at: datetime,
    note: str | None = None,
    actor: str | None = None,
    move_id: str | None = None,
) -> list[MergeRecord]:
    """Write one record per merge, folding a repeat of the same merge into its live record so inserts stay idempotent.

    A reverted record of the same pair moves to an id of its own first, so the earlier merge and its undo stay listed.
    A dropped relation has no stored evidence to carry back, so its rewrite keeps the evidence it would have recorded.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param resolution (Resolution): the planned merges.
    @param source_id (str | None): the inserted source, if any.
    @param source_version (str | None): the inserted source's version, if any.
    @param evidence (list[Evidence]): the insert's source-level evidence, empty without a source.
    @param created_at (datetime): the insert time.
    @param note (str | None): why a merge by hand was made.
    @param actor (str | None): who made a merge by hand.
    @param move_id (str | None): the attempt of a merge of stored entities, or None to keep the one of each record.
    @return (list[MergeRecord]): the stored records, in candidate order.
    """
    if not resolution.merges:
        return []
    for rewrite, own in resolution.held:
        rewrite.evidence = _ops.relation_evidence(own, evidence, source_id=source_id, source_version=source_version)
    keyed = [(_ids.entity_merge_id(m.survivor_id, m.absorbed_id), m) for m in resolution.merges]
    stored = await _ops._nodes_by_id(runner, ns, L_MERGE, [mid for mid, _ in keyed])
    entries = await _load_entries(runner, ns, list(stored.values()))
    records, archived = [], []
    for mid, merge in keyed:
        absorbed = _dump(merge.candidate)
        absorbed["id"] = merge.absorbed_id
        rec = MergeRecord(
            id=mid,
            survivor_id=merge.survivor_id,
            absorbed_id=merge.absorbed_id,
            absorbed=absorbed,
            reason=merge.decision.reason,
            confidence=merge.decision.confidence,
            matched=merge.decision.matched,
            note=note,
            actor=actor,
            source_id=source_id,
            source_ids=[] if source_id is None else [source_id],
            added_aliases=merge.added_aliases,
            replaced_aliases=merge.replaced_aliases,
            added_external_ids=merge.added_external_ids,
            added_properties=merge.added_properties,
            rewrites=merge.rewrites,
            created_at=created_at,
        )
        prev = _decode_merge(stored[mid], entries[mid]) if mid in stored else None
        if prev is not None and prev.reverted_at is None:
            rec = prev.model_copy(
                update={
                    "note": prev.note if note is None else note,
                    "actor": prev.actor if actor is None else actor,
                    "source_ids": _ops._dedup_list([*prev.source_ids, *rec.source_ids]),
                    "absorbed": _dump(_fold_absorbed(EntityInput.model_validate(prev.absorbed), merge.candidate)),
                    "added_aliases": _ops._dedup_list([*prev.added_aliases, *merge.added_aliases]),
                    "replaced_aliases": _ops._dedup_list([*prev.replaced_aliases, *merge.replaced_aliases]),
                    "added_external_ids": _ops._dedup_list([*prev.added_external_ids, *merge.added_external_ids]),
                    "added_properties": _ops._dedup_list([*prev.added_properties, *merge.added_properties]),
                    "rewrites": _fold_rewrites(prev.rewrites, merge.rewrites),
                }
            )
        elif prev is not None:
            archived.append(prev.model_copy(update={"id": _ids.entity_merge_id(mid, stored[mid]["created_at"])}))
        records.append(rec)
    moves = {mid: move_id or stored[mid].get("move_id") if mid in stored else move_id for mid, _ in keyed}
    await _write_merges(runner, ns, [*archived, *records], entries, moves)
    return [_without_hand(rec) for rec in records]


def merge_warnings(records: list[MergeRecord]) -> list[InsertWarning]:
    """One entity_merged warning per merge, so callers notice that an entity was folded into another.

    @param records (list[MergeRecord]): the merges.
    @return (list[InsertWarning]): the warnings.
    """
    return [
        InsertWarning(
            code="entity_merged",
            message=(
                f"entity {rec.absorbed_id} merged into {rec.survivor_id} "
                f"({rec.reason}, confidence {rec.confidence!r}, merge id {rec.id}); undo with unmerge"
            ),
            source_id=rec.source_id,
            merge_id=rec.id,
        )
        for rec in records
    ]


def _own_id(oid: str, derived: str) -> str | None:
    return None if oid == derived else oid


async def merge_entities(
    runner: GraphPrimitives,
    ns: str,
    survivor_id: str,
    absorbed_id: str,
    schema: Schema | None,
    decision: tuple[float, str] = (1.0, "manual"),
    source_id: str | None = None,
    contradiction: str = "off",
    caps: Mapping[str, _ops.RelationCap] | None = None,
    note: str | None = None,
    actor: str | None = None,
    dry_run: bool = False,
) -> InsertResult:
    """Merge one stored entity into another as a resolver merge would, so unmerge reverses it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param survivor_id (str): the entity that keeps its id, name, type, and values.
    @param absorbed_id (str): the entity folded into it.
    @param schema (Schema | None): the active schema, for type compatibility.
    @param decision (tuple[float, str]): the confidence and reason the merge record keeps.
    @param source_id (str | None): the insert that made the merge, which its record and warnings name.
    @param contradiction (str): "supersede" settles contradictions on moved facts, "warn" keeps both and reports them,
        and "off" skips the check.
    @param caps (Mapping[str, RelationCap] | None): the schema's relation limits.
    @param note (str | None): why the merge is made, kept on its record.
    @param actor (str | None): who makes the merge, kept on its record.
    @param dry_run (bool): only read: return the survivor as it would be and the unstored record of what would move.
    @return (InsertResult): the survivor, what moved onto it, the merge record, and its warnings.
    """
    pair = [_ids.canonical_entity_id(survivor_id), _ids.canonical_entity_id(absorbed_id)]
    survivor_id, absorbed_id = pair
    if survivor_id == absorbed_id:
        raise ValidationError(f"cannot merge entity {absorbed_id!r} into itself", field="absorbed_id")
    if dry_run:
        runner = cast(GraphPrimitives, EdgePreview(runner))
    await _ops._lock_nodes(runner, ns, L_ENTITY, sorted(pair))
    found = await _ops._nodes_by_id(runner, ns, L_ENTITY, pair)
    for eid in pair:
        if eid not in found:
            raise await _ops.missing_entity(runner, ns, eid)
    survivor, absorbed = decode_entity(found[survivor_id]), decode_entity(found[absorbed_id])
    if survivor.placeholder:
        raise ValidationError(
            f"entity {survivor_id!r} is a placeholder; merge it into a stored entity instead", field="survivor_id"
        )
    if _ops.entity_type_key(survivor.type) not in compatible_types(absorbed.type, schema):
        raise ValidationError(
            f"cannot merge {absorbed.type} {absorbed_id!r} into {survivor.type} {survivor_id!r}: "
            "the types are not compatible; declare one type as a parent or alias of the other in the schema",
            field="absorbed_id",
        )
    await _ops.require_finished(runner, ns, found, {absorbed_id: ("merge_to", survivor_id)})
    edges = [
        e
        for side in ("from_in", "to_in")
        for e in await _ops._edges_into(runner, ns, L_ENTITY, L_ENTITY, side, [absorbed_id])
        if _ops._is_relation_type(e["type"])
    ]
    at = now()
    current = sorted(_ops.live_versions(edges, _ops._relation_of, at), key=lambda r: r.id)
    for rel in current:
        if rel.certified_at is not None:
            raise ValidationError(
                f"relation {rel.id} is certified by {rel.certified_by!r}, and merging {absorbed_id!r} into "
                f"{survivor_id!r} would change it",
                code="relation_certified",
            )
    profile = _ids.profile_id(absorbed_id)
    pref_edges = [
        *await _ops._edges_into(runner, ns, L_PROFILE, None, "from_in", [profile]),
        *await _ops._edges_into(runner, ns, L_PROFILE, L_ENTITY, "to_in", [absorbed_id]),
        *await _ops._preferences_about(runner, ns, {absorbed_id}),
    ]
    stances = [e for e in pref_edges if e["type"] in PREFERENCE_EDGE_TYPES]
    prefs = {p.id: p for p in _ops.live_versions(stances, _ops._preference_of, at)}
    touching = await _ops._traces_touching_entities(runner, ns, [absorbed_id])
    tids = set(touching)
    considered = await _ops._edges_into(runner, ns, L_TRACE, L_ENTITY, "to_in", [absorbed_id], type=R_CONSIDERED)
    tids |= {e["from_id"] for e in considered}
    traces = await _ops.get_traces(runner, ns, sorted(tids))
    finished, recorded = await _finish_moves(runner, ns, survivor_id, absorbed)
    retired = await _retired_moves(runner, ns, edges, {r.id for r in current}, absorbed_id, survivor_id, recorded)
    stances_retired = await _retired_preference_moves(
        runner, ns, stances, set(prefs), absorbed_id, survivor_id, recorded
    )
    old_steps = {rid: new for (kind, rid), new in recorded.items() if kind == "relation"}
    old_steps.update((str(rw.original["id"]), rw.id) for rw, _ in retired)
    moving = {r.id for r in current} | finished | old_steps.keys()
    facts = Extraction(
        relations=[
            RelationInput(
                id=_own_id(r.id, _ids.relation_id(r.from_entity, r.type, r.to_entity)),
                **r.model_dump(include={"from_entity", "type", "to_entity", "properties", "event_time"}),
            )
            for r in current
        ],
        preferences=[
            PreferenceInput(
                id=_own_id(p.id, _ids.preference_id(p.subject_entity, p.stance, p.key, p.value_entity)),
                **p.model_dump(include=set(PreferenceInput.model_fields) - {"id"}),
            )
            for _, p in sorted(prefs.items())
        ],
        decisions=[
            DecisionTraceInput(
                id=_own_id(d.id, _ids.decision_id(d.actor_entity, d.title)),
                steps=[
                    s.relation_id
                    for s in d.steps
                    if s.relation_id in moving or absorbed_id not in (s.from_entity, s.to_entity)
                ],
                **d.model_dump(include=set(DecisionTraceInput.model_fields) - {"id", "steps"}),
            )
            for d in traces
        ],
    )
    raw = {
        r.id: await _evidence_rows(runner, ns, r.id) or ([] if r.source_count else [_ops.hand_row(r.properties)])
        for r in current
    }
    evidence = {rid: [decode_evidence(row) for row in rows] for rid, rows in raw.items()}
    own_rows = await _evidence_rows(runner, ns, absorbed_id)
    if not own_rows and not absorbed.source_count and not absorbed.placeholder:
        own_rows = [_ops.hand_row(absorbed.properties, [*absorbed.aliases, absorbed.name])]
    rids = _ops._dedup_list(e["props"]["id"] for e in edges)

    candidate = EntityInput(**absorbed.model_dump(include={"type", "name", "aliases", "external_ids", "properties"}))
    merge = _Merge(
        absorbed_id,
        survivor_id,
        candidate,
        ResolutionDecision(target_id=survivor_id, confidence=decision[0], reason=decision[1]),
    )
    merge.note(_absorb_into(survivor, candidate, absorbed.name))
    resolution, held = Resolution(facts, [merge]), []
    mapping = {absorbed_id: survivor_id}
    rewritten = await _rewrite_refs(
        runner,
        ns,
        facts,
        mapping,
        {absorbed_id: merge},
        resolution.warnings,
        resolution.via,
        held,
        True,
        {*rids, *prefs, *tids},
        old_steps,
    )
    for rw, _ in held:
        rid = _rid_of(RelationInput.model_validate(rw.original))
        rows = [row for row in raw.pop(rid) if "id" in row]
        rw.evidence, vias = evidence.pop(rid)[: len(rows)], [_ops.evidence_via(row) for row in rows]
        rw.evidence_via = vias if any(v != [_ops.DIRECT] for v in vias) else []
    merge.rewrites.extend(rw for rw, _ in [*retired, *stances_retired])
    begun = _ops.begin_move(found[absorbed_id], "merge_to", survivor_id)
    saved = await runner.get_node(ns, L_MERGE, _ids.entity_merge_id(survivor_id, absorbed_id)) or {}
    bare = [] if saved.get("move_id") == begun["move_id"] else [_ops.HAND]
    backing = await _ops._evidence_of(runner, ns, [d.id for d in traces])
    for rw in (rw for rw in merge.rewrites if rw.kind == "decision"):
        if (did := _rewrite_key(rw)[2]) != rw.id:
            rw.evidence = [decode_evidence(row) for row in backing.get(did, [])] or bare
    await runner.upsert_nodes(ns, L_ENTITY, [(absorbed_id, begun)])
    records = await save_merges(
        runner,
        ns,
        resolution,
        source_id=source_id,
        source_version=None,
        evidence=[],
        created_at=at,
        note=note,
        actor=actor,
        move_id=begun["move_id"],
    )
    live_ids = {rid: _rid_of(rel) for rid, rel in zip(evidence, rewritten.relations, strict=True)}
    pids = [
        p.id or _ids.preference_id(p.subject_entity, p.stance, p.key, p.value_entity) for p in rewritten.preferences
    ]
    await _tag_evidence(runner, ns, [*retired, *stances_retired], records[0].id)
    await _move_retired(runner, ns, retired, {absorbed_id: survivor_id}, refs=live_ids)
    live_pids = dict(zip(sorted(prefs), pids, strict=True))
    await _move_retired_preferences(runner, ns, stances_retired, absorbed_id, survivor_id, at, refs=live_pids)
    marks = _ops.alias_marks(found[absorbed_id])
    [entity] = await _ops.upsert_entities(
        runner,
        ns,
        [_redirect(candidate, survivor)],
        evidence=[decode_evidence(row) for row in own_rows],
        created_at=at,
        via={survivor_id: [_ops.moved_via(row, [records[0].id]) for row in own_rows]},
        values={survivor_id: [_ops.evidence_values(row) for row in own_rows]},
        moving=True,
        marks={survivor_id: {"merged": {records[0].id: marks}}},
    )
    if found[absorbed_id].get("manual"):
        kept = cast(dict, await runner.get_node(ns, L_ENTITY, survivor_id))
        await runner.upsert_node(ns, L_ENTITY, survivor_id, {**kept, "manual": True}, extra_label=entity.type)
    items = [(rel, evidence[rid]) for rid, rel in zip(evidence, rewritten.relations, strict=True)]
    dids = [d.id or _ids.decision_id(d.actor_entity, d.title) for d in rewritten.decisions]
    moved = dict(zip([*sorted(prefs), *(d.id for d in traces)], [*pids, *dids], strict=True))
    await _ops.clear_pending_tombstones(runner, ns, "entity", {absorbed_id: absorbed.created_at})
    await _ops.clear_pending_tombstones(runner, ns, "relation", _ops._first_created(edges))
    for rid in (rid for rid, (rel, _) in zip(evidence, items, strict=True) if _rid_of(rel) == rid):
        await runner.delete_edges(ns, rid)
    for pid in sorted(prefs):
        if moved[pid] == pid:
            await runner.delete_edges(ns, pid)
    settle = contradiction == "supersede"
    settlement_warnings: list[InsertWarning] = []
    kept = {_rid_of(rel) for rel in rewritten.relations} | {str(rw.original["id"]) for rw, _ in retired}
    left = [rid for rid in rids if rid not in kept]
    begun = [rw for rw in records[0].rewrites if rw.kind == "relation" and records[0].created_at >= absorbed.created_at]
    versions = await _ops._relation_versions(runner, ns, _ops._dedup_list(rw.id for rw in begun if rw.existed))
    since = to_iso(records[0].created_at)
    before = {rid: [e for e in found if e["props"]["created_at"] < since] for rid, found in versions.items()}
    was_current = {
        rid for rid, old in before.items() if old and not max(old, key=_ops._revision)["props"].get("invalidated_at")
    }
    fresh = {_rid_of(RelationInput.model_validate(rw.original)) for rw in begun if rw.id not in was_current}
    relations = await _ops.upsert_relations(
        runner,
        ns,
        items,
        default_event_time=None,
        created_at=at,
        contradiction="supersede" if settle else "off",
        caps=caps if settle else None,
        warnings=settlement_warnings,
        via=[
            [_ops.moved_via(row, resolution.statements(rel)) for row in raw[rid]]
            for rid, (rel, _) in zip(raw, items, strict=True)
        ],
        values=[[_ops.evidence_values(row) for row in raw[rid]] for rid in raw],
        replaces={rid: None if rid in fresh else live_ids.get(rid) for rid in left},
        moving=True,
    )
    preferences = await _ops.upsert_preferences(
        runner,
        ns,
        list(rewritten.preferences),
        default_event_time=None,
        created_at=at,
        settle=False,
        warnings=settlement_warnings,
    )
    renamed = {**{rid: _rid_of(rel) for rid, (rel, _) in zip(evidence, items, strict=True)}, **moved}
    ended = [*(r for r in current if not r.is_current), *(p for p in prefs.values() if not p.is_current)]
    await _ops.retire_moved(runner, ns, ended, renamed, at)
    if settle:
        for pref in preferences:
            current_pref = await _ops.get_preference(runner, ns, pref.id)
            if current_pref is not None:
                _, warnings = await _ops._settle_preference(runner, ns, current_pref)
                settlement_warnings.extend(warnings)
    newest = [await _ops._newest_edge(runner, ns, p.id, _ops._is_preference_type) for p in preferences]
    preferences = [_ops._preference_of(edge) for edge in newest if edge is not None]
    decisions = [
        await _ops.upsert_trace(
            runner,
            ns,
            tid=tid,
            step_rel_ids=list(d.steps),
            status=d.status or "completed",
            created_at=old.created_at,
            updated_at=at,
            **d.model_dump(include={"title", "actor_entity", "summary", "rationale", "outcome_entity", "event_time"}),
            alternative_entities=list(d.alternative_entities),
        )
        for tid, d, old in zip(dids, [] if dry_run else rewritten.decisions, traces, strict=not dry_run)
    ]
    await _move_evidence(runner, ns, moved)
    stated = [*moved.values(), *(rw.id for rw, _ in stances_retired)]
    if not dry_run:
        await _ops.rename_stated_refs(runner, ns, stated, {absorbed_id: survivor_id}, records[0].id)
    for tid in sorted(() if dry_run else tids):
        if moved.get(tid) != tid:
            await _ops._delete_moved_trace(runner, ns, tid, touching.get(tid, ()))
    for pid in sorted(prefs):
        if moved[pid] != pid:
            await runner.delete_edges(ns, pid)
    for rid in left:
        await _ops._delete_evidence(runner, ns, rid)
        await runner.delete_edges(ns, rid)
    await runner.delete_nodes(ns, L_PROFILE, [profile])
    await _ops._delete_evidence(runner, ns, absorbed_id)
    await _ops.delete_entity_nodes(runner, ns, [absorbed_id])
    result = InsertResult(
        created_at=at,
        entities=[entity],
        relations=_ops.unique_by_id(relations),
        preferences=_ops.unique_by_id(preferences),
        decisions=decisions,
        warnings=[
            *merge_warnings(records),
            *(w.model_copy(update={"source_id": source_id}) for w in (*settlement_warnings, *resolution.warnings)),
        ],
        merges=records,
    )
    if contradiction == "warn":
        await _warn_conflicts(runner, ns, [result], source_id, caps)
    if dry_run:
        return InsertResult(created_at=at, entities=[survivor], warnings=result.warnings, merges=records)
    return result


async def _warn_conflicts(
    runner: GraphPrimitives,
    ns: str,
    results: Sequence[InsertResult],
    source_id: str | None,
    caps: Mapping[str, _ops.RelationCap] | None,
) -> None:
    """Add to the last of some merges a warning for each conflict the facts they moved are left in once all are done.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param results (Sequence[InsertResult]): what each merge returned, in order.
    @param source_id (str | None): the insert that made the merges, which the warnings name.
    @param caps (Mapping[str, RelationCap] | None): the schema's relation limits.
    @return (None): nothing.
    """
    relations = _ops.unique_by_id(r for res in results for r in res.relations if r.created_at == res.created_at)
    preferences = _ops.unique_by_id(
        p
        for res in results
        for p in res.preferences
        if p.created_at == res.created_at and res.merges[0].survivor_id in (p.subject_entity, p.value_entity)
    )
    for warning in await _ops.moved_conflicts(runner, ns, relations, preferences, caps):
        results[-1].warnings.append(warning.model_copy(update={"source_id": source_id}))


async def _retired_moves(
    runner: GraphPrimitives,
    ns: str,
    edges: list[dict],
    live: set[str],
    absorbed_id: str,
    survivor_id: str,
    recorded: Mapping[tuple[str, str], str],
) -> list[tuple[MergeRewrite, list[dict]]]:
    """Plan the move of each relation of the absorbed entity with no current version onto the survivor, as retype does.

    A relation keeps its own id where its derived id is taken, and one that would join the two entities stays behind. A
    relation a cut-off run of the same merge recorded keeps the id it recorded, though that run already wrote it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param edges (list[dict]): every version of the absorbed entity's relations.
    @param live (set[str]): the ids of the relations with a current version, which the merge rewrites.
    @param absorbed_id (str): the absorbed entity.
    @param survivor_id (str): the surviving entity.
    @param recorded (Mapping[tuple[str, str], str]): each (kind, original id) a cut-off run recorded to its new id.
    @return (list[tuple[MergeRewrite, list[dict]]]): each move as the merge records it, with the versions it moves.
    """
    ends = {absorbed_id: survivor_id}
    versions: dict[str, dict[int, dict]] = {}
    for e in edges:
        rid = e["props"]["id"]
        if rid not in live and ends.get(e["from_id"], e["from_id"]) != ends.get(e["to_id"], e["to_id"]):
            versions.setdefault(rid, {})[_ops._revision(e)] = e
    ids = _relation_ids([e for group in versions.values() for e in group.values()], ends, None)
    taken = set(live)
    moves = []
    for rid in sorted(versions):
        group = sorted(versions[rid].values(), key=_ops._revision)
        new = recorded.get(("relation", rid)) or ids[rid]
        if (
            ("relation", rid) not in recorded
            and new != rid
            and (new in taken or await _ops.relation_exists(runner, ns, new))
        ):
            new = rid
        taken.add(new)
        e = group[-1]
        original = {"id": rid, "from_entity": e["from_id"], "type": e["type"], "to_entity": e["to_id"]}
        rewritten = {**original, "id": new, "from_entity": ends.get(e["from_id"], e["from_id"])}
        rewritten["to_entity"] = ends.get(e["to_id"], e["to_id"])
        rw = MergeRewrite(kind="relation", id=new, original=original, rewritten=rewritten, retired=True)
        rw.carried = [{"revision": _ops._revision(e), "created_at": e["props"]["created_at"]} for e in group]
        moves.append((rw, group))
    return moves


async def _retired_preference_moves(
    runner: GraphPrimitives,
    ns: str,
    stances: list[dict],
    live: set[str],
    absorbed_id: str,
    survivor_id: str,
    recorded: Mapping[tuple[str, str], str],
) -> list[tuple[MergeRewrite, list[dict]]]:
    """Plan the move of each preference of the absorbed entity with no current version onto the survivor.

    A preference keeps its own id where its derived id is taken, and one whose subject and value would both be the
    survivor stays behind. The rows that name the absorbed entity only find the preferences: each moves with every
    version, and one whose newest version is current is not retired and stays. A preference a cut-off run of the same
    merge recorded keeps the id it recorded.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param stances (list[dict]): every version of the preferences the absorbed entity holds or is the value of.
    @param live (set[str]): the ids of the preferences with a current version, which the merge rewrites.
    @param absorbed_id (str): the absorbed entity.
    @param survivor_id (str): the surviving entity.
    @param recorded (Mapping[tuple[str, str], str]): each (kind, original id) a cut-off run recorded to its new id.
    @return (list[tuple[MergeRewrite, list[dict]]]): each move as the merge records it, with the versions it moves.
    """

    def swap(eid: str | None) -> str | None:
        return survivor_id if eid == absorbed_id else eid

    about = await _ops._paged(
        partial(runner.match_edges, ns, from_label=L_PROFILE, equals={"about_entity": absorbed_id}), page=_ops._BATCH
    )
    found = {str(e["props"]["id"]) for e in [*stances, *about] if e["type"] in PREFERENCE_EDGE_TYPES}
    taken, moves = set(live), []
    for pid in sorted(found - live):
        rows = await _ops._typed_edge_versions(runner, ns, pid, lambda t: t in PREFERENCE_EDGE_TYPES)
        rows = sorted(rows, key=lambda e: absorbed_id in (e["props"]["subject_entity"], e["to_id"]))
        group = sorted({_ops._revision(e): e for e in rows}.values(), key=_ops._revision)
        p = _ops._preference_of(group[-1])
        subject, value = swap(p.subject_entity), swap(p.value_entity)
        if p.is_current or subject == value == survivor_id:
            continue
        held, by = group[-1]["props"]["subject_entity"], group[-1]["to_id"]
        derived = pid == _ids.preference_id(held, p.stance, p.key, by)
        new = _ids.preference_id(swap(held) or held, p.stance, p.key, swap(by) or by) if derived else pid
        new = recorded.get(("preference", pid)) or new
        if (
            ("preference", pid) not in recorded
            and new != pid
            and (new in taken or await _ops.preference_exists(runner, ns, new))
        ):
            new = pid
        taken.add(new)
        original = PreferenceInput(id=pid, **p.model_dump(include=set(PreferenceInput.model_fields) - {"id"}))
        update = {"id": new, "subject_entity": subject, "value_entity": value, "about_entity": swap(p.about_entity)}
        rewritten = original.model_copy(update=update)
        rw = MergeRewrite(kind="preference", id=new, original=_dump(original), rewritten=_dump(rewritten), retired=True)
        rw.carried = [
            {
                "revision": _ops._revision(e),
                "created_at": e["props"]["created_at"],
                "subject_entity": e["props"]["subject_entity"],
                "value_entity": e["to_id"],
                "about_entity": e["props"].get("about_entity"),
            }
            for e in group
        ]
        moves.append((rw, group))
    return moves


async def _move_retired_preferences(
    runner: GraphPrimitives,
    ns: str,
    moves: Sequence[tuple[MergeRewrite, list[dict]]],
    frm: str,
    to: str,
    created_at: datetime,
    back: bool = False,
    refs: Mapping[str, str] | None = None,
) -> None:
    """Write every version of some retired preferences from one entity onto another, with their evidence.

    Moving back returns only the ends the merge moved in that version, so one that was the survivor before stays. The
    new rows are written before the old ids are deleted, so a cut-off move loses no version; a preference that keeps
    its id leaves its old rows to the deletion of the absorbed entity and its profile, or, moving back, is parked under
    another id while its own is deleted and written again, and a retry reads what a cut-off move parked.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param moves (Sequence[tuple[MergeRewrite, list[dict]]]): each recorded move with the versions it moves.
    @param frm (str): the entity the preferences leave.
    @param to (str): the entity they move to.
    @param created_at (datetime): the creation time of a profile the move has to create.
    @param back (bool): True to move each preference from its rewritten id back to its original id.
    @param refs (Mapping[str, str] | None): each other preference id that changes, for the stances that retired these.
    @return (None): nothing.
    """
    pids = {str(rw.id if back else rw.original["id"]): str(rw.original["id"] if back else rw.id) for rw, _ in moves}
    rows = []
    parked = {pid: _parked(pid) for pid, new in pids.items() if new == pid} if back else {}
    for rw, group in moves:
        if rw.id in parked:
            have = {_ops._revision(e) for e in group}
            left = await _ops._typed_edge_versions(runner, ns, parked[rw.id], lambda t: t in PREFERENCE_EDGE_TYPES)
            group = [
                *group,
                *({**e, "props": {**e["props"], "id": rw.id}} for e in left if _ops._revision(e) not in have),
            ]
        held = {int(str(v["revision"])): v for v in rw.carried}
        for e in group:
            was = held.get(_ops._revision(e)) or (rw.carried[-1] if rw.carried else rw.original)

            def end(eid: str | None, field: str, was: Mapping[str, Any] = was) -> str | None:
                return to if eid == frm and (not back or was.get(field) == to) else eid

            p, by = e["props"], e["props"].get("invalidated_by")
            subject = end(p["subject_entity"], "subject_entity")
            props: dict[str, Any] = {**p, "id": pids[p["id"]], "subject_entity": subject}
            props["about_entity"] = end(p.get("about_entity"), "about_entity")
            if by:
                props["invalidated_by"] = {**(refs or {}), **pids}.get(by, by)
            rows.append((e["type"], _ids.profile_id(props["subject_entity"]), end(e["to_id"], "value_entity"), props))
    if rows:
        await _ops._ensure_profiles(runner, ns, sorted({props["subject_entity"] for *_, props in rows}), created_at)
        await _ops._precheck_edges(runner, ns, L_PROFILE, L_ENTITY, rows)
        await _ops.schedule(runner, ns, [props for *_, props in rows])
        copies = [(*row, {**props, "id": parked[props["id"]]}) for *row, props in rows if props["id"] in parked]
        if copies:
            await runner.create_edges(ns, L_PROFILE, L_ENTITY, copies)
        for pid in parked:
            await runner.delete_edges(ns, pid)
        await runner.create_edges(ns, L_PROFILE, L_ENTITY, rows)
        await _move_evidence(runner, ns, pids)
    for pid in (*parked.values(), *(pid for pid, new in pids.items() if new != pid)):
        await runner.delete_edges(ns, pid)


async def _move_retired(
    runner: GraphPrimitives,
    ns: str,
    moves: Sequence[tuple[MergeRewrite, list[dict]]],
    ends: Mapping[str, str],
    back: bool = False,
    refs: Mapping[str, str] | None = None,
) -> None:
    """Write every version of some retired relations onto new endpoints, with their evidence, and delete the old ones.

    The new rows are written before the old ids are deleted, so a cut-off move loses no version. A relation that keeps
    its id leaves its old rows to the deletion of the absorbed entity, or, moving back, is parked under another id
    while its own is deleted and written again, and a retry reads what a cut-off move parked.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param moves (Sequence[tuple[MergeRewrite, list[dict]]]): each recorded move with the versions it moves.
    @param ends (Mapping[str, str]): each entity id that changes to its new id.
    @param back (bool): True to move each relation from its rewritten id back to its original id.
    @param refs (Mapping[str, str] | None): each other relation id that changes, for the relations that retired these.
    @return (None): nothing.
    """
    ids = {str(rw.id if back else rw.original["id"]): str(rw.original["id"] if back else rw.id) for rw, _ in moves}
    by = {**(refs or {}), **ids}
    edges = [
        {
            **e,
            "props": {
                **e["props"],
                "invalidated_by": by.get(e["props"]["invalidated_by"], e["props"]["invalidated_by"]),
            },
        }
        if e["props"].get("invalidated_by")
        else e
        for _, group in moves
        for e in group
    ]
    parked = {rid: _parked(rid) for rid, new in ids.items() if new == rid} if back else {}
    if parked:
        held = {(e["props"]["id"], _ops._revision(e)) for e in edges}
        for rid, versions in (await _ops._relation_versions(runner, ns, list(parked.values()))).items():
            own = next(k for k, v in parked.items() if v == rid)
            edges += [
                {**e, "props": {**e["props"], "id": own}} for e in versions if (own, _ops._revision(e)) not in held
            ]
        rows = [
            (
                e["type"],
                ends.get(e["from_id"], e["from_id"]),
                ends.get(e["to_id"], e["to_id"]),
                {**e["props"], "id": parked[e["props"]["id"]]},
            )
            for e in edges
            if e["props"]["id"] in parked
        ]
        if rows:
            await runner.create_edges(ns, L_ENTITY, L_ENTITY, rows)
        for rid in parked:
            await runner.delete_edges(ns, rid)
    if edges:
        await move_relations(runner, ns, edges, ends, ids=ids)
    for rid in parked.values():
        await runner.delete_edges(ns, rid)
    for rid in (rid for rid, new in ids.items() if new != rid):
        await runner.delete_edges(ns, rid)


async def _finish_moves(
    runner: GraphPrimitives, ns: str, survivor_id: str, absorbed: Entity
) -> tuple[set[str], dict[tuple[str, str], str]]:
    """Write again what a cut-off merge of the same pair deleted to move under the same id, from its record.

    A relation or preference that keeps its id is deleted before it is written on the survivor, since one id holds one
    pair of ends. The record is written first, so it still names each one; a relation is written again until its
    evidence carries the merge. A record older than the absorbed entity belongs to an earlier merge, and is left alone.
    A retired relation is not written here: its old versions stay until the new ones are written, so the
    merge moves it again, under the id the record gives it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param survivor_id (str): the surviving entity.
    @param absorbed (Entity): the absorbed entity.
    @return (tuple[set[str], dict[tuple[str, str], str]]): the ids of the relations the record moves under their own
        ids, and each (kind, original id) of a retired move the record holds to its new id.
    """
    mid = _ids.entity_merge_id(survivor_id, absorbed.id)
    stored = list((await _ops._nodes_by_id(runner, ns, L_MERGE, [mid])).values())
    records = [r for r in await decode_merges(runner, ns, stored) if r.reverted_at is None]
    if not records or records[0].created_at < absorbed.created_at:
        return set(), {}
    via = _ops.via_of([mid])
    kept = set()
    recorded = {(rw.kind, str(rw.original["id"])): rw.id for rw in records[0].rewrites if rw.retired}
    for rw in records[0].rewrites:
        if rw.dropped or rw.kind == "decision" or rw.retired:
            continue
        if rw.kind == "preference":
            pref = PreferenceInput.model_validate(rw.original)
            pid = pref.id or _ids.preference_id(pref.subject_entity, pref.stance, pref.key, pref.value_entity)
            if rw.id == pid and not await _ops.preference_exists(runner, ns, rw.id):
                await _ops.upsert_preferences(
                    runner,
                    ns,
                    [PreferenceInput.model_validate(rw.rewritten)],
                    default_event_time=None,
                    created_at=now(),
                    settle=False,
                )
            continue
        if rw.id != _rid_of(RelationInput.model_validate(rw.original)):
            continue
        kept.add(rw.id)
        rows = await _evidence_rows(runner, ns, rw.id)
        if await _ops.relation_exists(runner, ns, rw.id) and all(
            mid in " ".join(_ops.evidence_via(r)).split() for r in rows
        ):
            continue
        await runner.delete_edges(ns, rw.id)
        await _ops.upsert_relations(
            runner,
            ns,
            [(RelationInput.model_validate(rw.rewritten), [decode_evidence(r) for r in rows])],
            default_event_time=None,
            created_at=now(),
            via=[[_ops.moved_via(r, [via]) for r in rows]],
            values=[[_ops.evidence_values(r) for r in rows]],
            moving=True,
        )
    return kept, recorded


def _parked(object_id: str) -> str:
    """The id that holds a moved history while its own id is deleted and written again.

    @param object_id (str): the id that stays the same through the move.
    @return (str): the temporary id, the same on every retry.
    """
    return f"{object_id}:moving"


async def _restore_taken(
    runner: GraphPrimitives, ns: str, rw: MergeRewrite, absorbed_id: str, merged_at: datetime
) -> bool:
    """Whether a fact written since the merge holds the id a retired move would restore, so unmerge would overwrite it.

    A move under a new id needs its original id free; one that kept its id needs no version on the absorbed entity.
    Versions older than the merge are ones it carried, which a cut-off unmerge has already written back.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rw (MergeRewrite): the retired move.
    @param absorbed_id (str): the entity the unmerge restores.
    @param merged_at (datetime): when the merge was made.
    @return (bool): True when the original id is taken.
    """
    original = str(rw.original["id"])
    relation = rw.kind == "relation"
    keep = _ops._is_relation_type if relation else PREFERENCE_EDGE_TYPES.__contains__
    versions = [e for e in await runner.list_edge_versions(ns, original) if keep(e["type"])]
    if original == rw.id:
        ends = {absorbed_id, _ids.profile_id(absorbed_id)}
        versions = [e for e in versions if not ends.isdisjoint((e["from_id"], e["to_id"]))]
    decode = _ops._relation_of if relation else _ops._preference_of
    return bool(versions) and min(decode(e).created_at for e in versions) > merged_at


@dataclass
class _Parted:
    rw: MergeRewrite
    back: list[dict]
    stay: list[dict] = field(default_factory=list)
    carried: list[dict[str, Any]] = field(default_factory=list)
    stated: list[dict[str, Any]] = field(default_factory=list)
    stay_id: str = ""
    taken: bool = False


async def _stored_versions(runner: GraphPrimitives, ns: str, kind: str, rid: str) -> list[dict]:
    """Every stored version of one relation or preference.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param kind (str): "relation" or "preference".
    @param rid (str): its id.
    @return (list[dict]): the edge rows.
    """
    keep = _ops._is_relation_type if kind == "relation" else PREFERENCE_EDGE_TYPES.__contains__
    return await _ops._typed_edge_versions(runner, ns, rid, keep)


async def _brought_back(runner: GraphPrimitives, ns: str, rw: MergeRewrite, before: dict, version: dict) -> bool:
    """Whether a version written after a merge only continues the one before it, instead of stating the fact again.

    It does when the version before was not retired, when it only changes what retired that one or when, or
    when what retired that one was deleted, or was itself retired in the same write by something else, which brings the
    fact back.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rw (MergeRewrite): the retired move.
    @param before (dict): the version before it.
    @param version (dict): the version, which no new evidence came with.
    @return (bool): True when the version belongs with the history the merge carried.
    """
    if not before["props"].get("invalidated_at"):
        return True
    old, new = before["props"], version["props"]
    if (
        new.get("invalidated_known_at") == new["created_at"]
        and new.get("event_time") == (old.get("event_time") or old["created_at"])
        and all(new.get(key) == old.get(key) for key in ("properties_json", "strength", "about_entity"))
        and any(new.get(key) != old.get(key) for key in ("invalidated_by", "invalidated_at"))
    ):
        return True
    by = before["props"].get("invalidated_by")
    if not by or await runner.node_exists(ns, L_SOURCE_VERSION, by):
        return False
    retirers = await _stored_versions(runner, ns, rw.kind, by)
    return not retirers or any(
        e["props"].get("invalidated_known_at") == version["props"]["created_at"]
        and e["props"].get("invalidated_by") != rw.id
        for e in retirers
    )


async def _part_retired(
    runner: GraphPrimitives, ns: str, rw: MergeRewrite, versions: list[dict], merge_id: str
) -> _Parted:
    """Split a moved retired relation between what the merge carried and what was stated since.

    The evidence rows the merge tagged go back, and every other one stays. The versions the merge recorded go back
    with any later ones that only continue them, and the survivor keeps the versions from the first later statement
    on, or a copy of the newest one when the later evidence wrote no version. A version is one the merge recorded when
    its revision and its creation time both match, since a relation deleted and stated again starts at revision 1
    again. When none of them is still stored, nothing moves back. The record of hand updates goes to both, and the
    one that goes back keeps only those made before the versions that stay.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rw (MergeRewrite): the retired move.
    @param versions (list[dict]): every stored version under the moved id.
    @param merge_id (str): the merge being reverted.
    @return (_Parted): what moves back and what stays, under the id it stays at.
    """
    group = sorted({_ops._revision(e): e for e in versions}.values(), key=_ops._revision)
    held = {(int(str(v["revision"])), v.get("created_at")) for v in rw.carried}

    def carried(e: dict) -> bool:
        return (_ops._revision(e), e["props"]["created_at"]) in held

    if held and not any(carried(e) for e in group):
        return _Parted(rw, [])
    if not held:
        return _Parted(rw, group)
    out = _Parted(rw, group, stay_id=rw.id)
    for row in await _evidence_rows(runner, ns, rw.id):
        statements = _ops.evidence_via(row)
        hit = [s for s in statements if merge_id in s.split()]
        rest = [s for s in statements if s not in hit]
        if row["source_version"] == _ops.EDITED.source_version:
            hit, rest = statements, []
        back = _ops._dedup_list(_ops.via_of(m for m in s.split() if m != merge_id) for s in hit)
        for kept, rows in ((back, out.carried), (rest, out.stated)):
            if kept:
                rows.append({**row, "via": None if kept == [_ops.DIRECT] else kept})
    stamps = {row.get("created_at") for row in out.stated}
    cut = None
    for i, e in enumerate(group):
        if i and not carried(e):
            stated = e["props"]["created_at"] in stamps
            if stated or not await _brought_back(runner, ns, rw, group[i - 1], e):
                cut = i
                break
    if cut is None and not out.stated:
        return out
    out.back, out.stay = (group, group[-1:]) if cut is None else (group[:cut], group[cut:])
    out.stated += [row for row in out.carried if row["source_version"] == _ops.EDITED.source_version]
    if cut is not None:
        out.carried = _ops.edits_before(out.carried, group[cut]["props"]["created_at"])
    last, newest = out.back[-1], out.stay[-1]
    props = dict(last["props"])
    if not carried(last) and not props.get("invalidated_at"):
        props["is_current"] = True
    if "source_count" in props:
        sources = {row["source_id"] for row in out.carried if not _ops.is_hand(row)}
        props["source_count"] = min(props["source_count"], len(sources))
        live = await _ops._live_sources(runner, ns, out.stated)
        count = len(live.get(rw.id, ()))
        out.stay = [*out.stay[:-1], {**newest, "props": {**newest["props"], "source_count": count}}]
    out.back = [*out.back[:-1], {**last, "props": props}]
    if rw.id == rw.original["id"]:
        if rw.kind == "relation":
            out.stay_id = _ids.relation_id(newest["from_id"], newest["type"], newest["to_id"])
        else:
            p = _ops._preference_of(newest)
            out.stay_id = _ids.preference_id(p.subject_entity, p.stance, p.key, p.value_entity)
        out.taken = bool(await _stored_versions(runner, ns, rw.kind, out.stay_id))
    if "source_count" in props:
        await _ops._drop_witnesses(runner, ns, _ops._dedup_list([rw.id, str(rw.original["id"]), out.stay_id]))
    return out


async def _planned(
    runner: GraphPrimitives, ns: str, node: dict[str, Any], parts: list[_Parted], at: datetime
) -> list[_Parted]:
    """Save how an unmerge parts its retired relations before it changes any, or read what a cut-off one saved.

    Moving the rows back rewrites what the plan was worked out from, so a retry follows the saved plan instead of
    working it out again. What was stated since the plan was saved joins what stays.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param node (dict[str, Any]): the merge record node, which holds the plan until the merge is reverted.
    @param parts (list[_Parted]): the moves as parted from the rows stored now.
    @param at (datetime): when the plan is saved.
    @return (list[_Parted]): the parted moves to carry out.
    """
    saved: dict[str, Any] | None = _loads(node.get("undo_json"), None)
    if saved is None:
        plan = {
            str(part.rw.original["id"]): {
                "back": part.back,
                "stay": part.stay,
                "carried": part.carried,
                "stated": part.stated,
                "stay_id": part.stay_id,
                "taken": part.taken,
            }
            for part in parts
            if part.stay or part.carried
        }
        if plan:
            undo = _dumps({"at": to_iso(at), "parts": plan})
            await runner.upsert_nodes(ns, L_MERGE, [(node["id"], {**node, "undo_json": undo})])
        return parts
    since, out = from_iso(saved["at"]), []

    def later(stamp: str) -> bool:
        known = from_iso(stamp)
        return known is not None and since is not None and known > since

    for part in parts:
        held = saved["parts"].get(str(part.rw.original["id"]))
        if held is not None:
            rows = [*part.back, *part.stay]
            new = [e for e in rows if later(e["props"]["created_at"])]
            stated = [row for row in part.stated if later(row["created_at"])]
            part = _Parted(rw=part.rw, **{**held, "stay": [*held["stay"], *new], "stated": [*held["stated"], *stated]})
        out.append(part)
    return out


async def _part_evidence(runner: GraphPrimitives, ns: str, parts: Sequence[_Parted]) -> None:
    """Put the evidence of some parted moves, all of it moved back, on the original id, the id that stays, or both.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param parts (Sequence[_Parted]): the parted moves.
    @return (None): nothing.
    """
    fresh = [
        evidence_at(row, target)
        for part in parts
        for target, rows in ((str(part.rw.original["id"]), part.carried), (part.stay_id, part.stated))
        for row in rows
    ]
    written = {evid for evid, _ in fresh}
    old = [evidence_at(row, str(part.rw.original["id"]))[0] for part in parts for row in part.stated]
    if fresh:
        await runner.upsert_nodes(ns, L_EVIDENCE, fresh)
        await runner.delete_nodes(ns, L_EVIDENCE, [evid for evid in old if evid not in written])


async def _keep_stated(runner: GraphPrimitives, ns: str, parts: Sequence[_Parted], since: datetime) -> None:
    """Write the versions that stay on the survivor as a history of their own, numbered from 1.

    Where the survivor already has the relation under the id it would take, only the evidence joins it. What they
    retired since the merge points at the id they stay at.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param parts (Sequence[_Parted]): the parted moves, already moved back.
    @param since (datetime): when the merge was made.
    @return (None): nothing.
    """
    parts = [part for part in parts if part.stay]
    for label, kind in ((L_ENTITY, "relation"), (L_PROFILE, "preference")):
        rows = [
            (e["type"], e["from_id"], e["to_id"], {**e["props"], "id": part.stay_id, "revision": n})
            for part in parts
            if part.rw.kind == kind and not part.taken
            for n, e in enumerate(part.stay, 1)
        ]
        await _ops._precheck_edges(runner, ns, label, L_ENTITY, rows)
        if rows:
            await _ops.schedule(runner, ns, [props for *_, props in rows])
            await runner.create_edges(ns, label, L_ENTITY, rows)
    for part in parts:
        relation, original = part.rw.kind == "relation", str(part.rw.original["id"])
        if part.taken and (edge := await runner.get_current_edge(ns, part.stay_id)) is not None:
            stated = await _evidence_rows(runner, ns, part.stay_id)
            count = len((await _ops._live_sources(runner, ns, stated)).get(part.stay_id, ()))
            if relation and edge["props"].get("source_count") != count:
                await runner.update_current_edge(ns, part.stay_id, {"source_count": count})
        retired = [
            (e["type"], e["from_id"], e["to_id"], {**e["props"], "invalidated_by": part.stay_id})
            for e in (
                await _ops.retired_by(runner, ns, part.stay, {original})
                if relation
                else await _ops._stale_stances(
                    runner, ns, [{**s, "props": {**s["props"], "id": original}} for s in part.stay]
                )
            )
            if (known := from_iso(e["props"].get("invalidated_known_at"))) is not None and known > since
        ]
        if retired:
            await runner.create_edges(ns, L_ENTITY if relation else L_PROFILE, L_ENTITY, retired)


async def _tag_evidence(
    runner: GraphPrimitives, ns: str, moves: Sequence[tuple[MergeRewrite, list[dict]]], merge_id: str
) -> None:
    """Mark the evidence of some retired moves as carried by the merge, so unmerge tells it from what comes later.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param moves (Sequence[tuple[MergeRewrite, list[dict]]]): the moves, before they are written.
    @param merge_id (str): the merge.
    @return (None): nothing.
    """
    targets = [str(rw.original["id"]) for rw, _ in moves]
    rows = await _ops._nodes_where(runner, ns, L_EVIDENCE, "target_id", targets)
    if rows:
        tagged = [(row["id"], {**row, "via": _ops.moved_via(row, [merge_id])}) for row in rows]
        await runner.upsert_nodes(ns, L_EVIDENCE, tagged)


async def merge_bridges(
    runner: GraphPrimitives,
    ns: str,
    bridges: Sequence[tuple[str, str, str, float, str]],
    schema: Schema | None,
    source_id: str | None,
    contradiction: str = "off",
    caps: Mapping[str, _ops.RelationCap] | None = None,
) -> list[InsertResult]:
    """Merge the entities a fuzzy candidate also matched into its target, so clusters do not depend on insert order.

    Each bridge merges the group of the other match into the group of the target as it is joined. A pair whose
    groups' external ids clash, or whose absorbed group has a certified relation, stays apart.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param bridges (Sequence[tuple[str, str, str, float, str]]): each candidate, its target, another entity it
        matched, and that match's confidence and reason.
    @param schema (Schema | None): the active schema, for type compatibility.
    @param source_id (str | None): the inserted source, if any.
    @param contradiction (str): "warn" reports the contradictions the merges leave, "off" skips the check.
    @param caps (Mapping[str, RelationCap] | None): the schema's relation limits.
    @return (list[InsertResult]): one result per merge made.
    """
    parent: dict[str, str] = {}
    results = []
    for _, target, other, confidence, reason in bridges:
        survivor, absorbed = _root(parent, target), _root(parent, other)
        if survivor == absorbed:
            continue
        found = await _ops._nodes_by_id(runner, ns, L_ENTITY, [survivor, absorbed])
        if len(found) < 2 or _external_id_clash(
            decode_entity(found[absorbed]).external_ids, decode_entity(found[survivor]).external_ids
        ):
            continue
        try:
            results.append(
                await merge_entities(runner, ns, survivor, absorbed, schema, (confidence, reason), source_id)
            )
        except ValidationError as exc:
            if exc.code != "relation_certified":
                raise
            continue
        parent[absorbed] = survivor
    if contradiction == "warn" and results:
        await _warn_conflicts(runner, ns, results, source_id, caps)
    return results


def fold_bridges(result: InsertResult, bridged: Sequence[InsertResult]) -> InsertResult:
    """Fold the merges merge_bridges made into an insert's result, dropping what they moved off each absorbed entity.

    @param result (InsertResult): the insert's result.
    @param bridged (Sequence[InsertResult]): what merge_bridges returned.
    @return (InsertResult): the result with each merge's survivor, moved objects, record, and warnings.
    """
    for res in bridged:
        gone = res.merges[0].absorbed_id
        result = result.model_copy(
            update={
                "entities": _ops.unique_by_id([*(e for e in result.entities if e.id != gone), *res.entities]),
                "relations": _ops.unique_by_id(
                    [*(r for r in result.relations if gone not in (r.from_entity, r.to_entity)), *res.relations]
                ),
                "preferences": _ops.unique_by_id(
                    [
                        *(
                            p
                            for p in result.preferences
                            if gone not in (p.subject_entity, p.value_entity, p.about_entity)
                        ),
                        *res.preferences,
                    ]
                ),
                "decisions": _ops.unique_by_id([*result.decisions, *res.decisions]),
                "warnings": [*result.warnings, *res.warnings],
                "merges": [*result.merges, *res.merges],
            }
        )
    return result


async def list_merges(runner: GraphPrimitives, ns: str, entity_id: str, *, skip: int, limit: int) -> list[MergeRecord]:
    """List the merge records whose survivor is an entity, or that absorbed it when it is gone, ordered by merge id.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param entity_id (str): the surviving entity id, or the id of an absorbed entity.
    @param skip (int): rows to skip.
    @param limit (int): maximum rows.
    @return (list[MergeRecord]): the records; raises NotFoundError for an unknown entity with no records.
    """
    entity_id = _ids.canonical_entity_id(entity_id)
    gone = not await runner.node_exists(ns, L_ENTITY, entity_id)
    absorbed = gone and await runner.match_nodes(ns, L_MERGE, equals={"absorbed_id": entity_id}, limit=1)
    side = "absorbed_id" if absorbed else "survivor_id"
    rows = await runner.match_nodes(ns, L_MERGE, equals={side: entity_id}, skip=skip, limit=limit)
    if gone and not rows and skip == 0:
        raise await _ops.missing_entity(runner, ns, entity_id)
    return await decode_merges(runner, ns, rows)


async def decode_merges(runner: GraphPrimitives, ns: str, rows: list[dict[str, Any]]) -> list[MergeRecord]:
    """Rebuild stored merge records with their source and rewrite entries, in the order given.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rows (list[dict[str, Any]]): the stored merge record nodes.
    @return (list[MergeRecord]): the records.
    """
    entries = await _load_entries(runner, ns, rows)
    return [_without_hand(_decode_merge(r, entries[r["id"]])) for r in rows]


async def _evidence_rows(runner: GraphPrimitives, ns: str, relation_id: str) -> list[dict[str, Any]]:
    return await _ops._nodes_where(runner, ns, L_EVIDENCE, "target_id", [relation_id])


@dataclass
class _Split:
    carried: list[tuple[Evidence, list[str], dict[str, Any]]] = field(default_factory=list)
    changed: list[tuple[dict[str, Any], list[str]]] = field(default_factory=list)
    emptied: list[str] = field(default_factory=list)
    sources: set[str] = field(default_factory=set)


def _statement_of(rw: MergeRewrite, merge_id: str) -> str:
    """The via entry of the statement one rewrite redirected: this merge and each other merge still redirecting it.

    An endpoint whose rewritten id differs from its original is still redirected by the merge of that original into
    that survivor, so a statement two merges redirect is told apart from one only this merge redirects.

    @param rw (MergeRewrite): a relation rewrite of the merge being reverted, as forwarded so far.
    @param merge_id (str): the merge being reverted.
    @return (str): the entry, as _ops.via_of gives it.
    """
    ends = [(rw.original.get(k), rw.rewritten.get(k)) for k in ("from_entity", "to_entity")]
    return _ops.via_of([merge_id, *(_ids.entity_merge_id(new, old) for old, new in ends if old != new)])


def _carries(entry: str, statement: str, earlier: Collection[str]) -> bool:
    """Whether an evidence via entry is a rewrite's statement, or that statement moved on by earlier live merges.

    @param entry (str): one via entry of an evidence row.
    @param statement (str): the rewrite's statement, from _statement_of.
    @param earlier (Collection[str]): the ids of the live merges made before the merge being reverted.
    @return (bool): whether the entry moves with the rewrite.
    """
    have, want = set(entry.split()), set(statement.split())
    return entry == statement or (want < have and have - want <= set(earlier))


def _split_evidence(rows: list[dict[str, Any]], statement: str, merge_id: str, earlier: Collection[str] = ()) -> _Split:
    """Split a relation's evidence between the statement one rewrite carried onto it and the ones that stay.

    Each row lists the statements that wrote it (see _ops.evidence_via). The rewrite's statement moves with the
    merge, minus that merge's id, so a row another merge also carried keeps that merge on its new relation, and a row
    an earlier merge moved before this one keeps that merge. Every other statement, stated directly, by another
    merge, or by another rewrite of this one, stays, so a row both kinds wrote is on both relations. The record of a
    hand write moves with any statement this merge carried, since a retype since then changes the rewrite's statement.

    @param rows (list[dict[str, Any]]): the relation's stored evidence rows.
    @param statement (str): the rewrite's statement, from _statement_of.
    @param merge_id (str): the merge being reverted.
    @param earlier (Collection[str]): the ids of the live merges made before it.
    @return (_Split): the evidence to carry, each with its statements there; each row that stays with fewer
        statements; the rows no statement backs any more; and the distinct sources of the rows that stay.
    """
    out = _Split()
    for row in rows:
        statements = _ops.evidence_via(row)
        hand = _ops.is_hand(row)
        hit = [s for s in statements if _carries(s, statement, earlier) or (hand and merge_id in s.split())]
        rest = [s for s in statements if s not in hit]
        if hit:
            back = _ops._dedup_list(_ops.via_of(m for m in s.split() if m != merge_id) for s in hit)
            out.carried.append((decode_evidence(row), back, _ops.evidence_values(row)))
            if rest:
                out.changed.append((row, rest))
            else:
                out.emptied.append(row["id"])
        if rest:
            out.sources.add(row["source_id"])
    return out


async def _leave_evidence(runner: GraphPrimitives, ns: str, relation_id: str, split: _Split) -> None:
    """Take a merge's statements off a relation that stays, and recount the distinct sources its evidence keeps.

    The count is written before any row is changed or deleted, so a write that fails partway leaves the merge's
    rows in place and a retried unmerge finds them again; the evidence was already carried to the restored relation.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param relation_id (str): the relation the merge rewrote onto.
    @param split (_Split): what _split_evidence found on it.
    @return (None): nothing.
    """
    await _ops._drop_witnesses(runner, ns, [relation_id])
    edge = await runner.get_current_edge(ns, relation_id)
    count = len(split.sources - {_ops.HAND.source_id})
    if edge is not None and edge["props"].get("source_count") != count:
        await runner.update_current_edge(ns, relation_id, {"source_count": count})
    await _write_split(runner, ns, split)


async def _write_split(runner: GraphPrimitives, ns: str, split: _Split) -> None:
    """Rewrite the evidence rows that keep fewer statements and delete the ones no statement backs.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param split (_Split): what _split_evidence found.
    @return (None): nothing.
    """
    if split.changed:
        rows = [(row["id"], {**row, "via": None if rest == [_ops.DIRECT] else rest}) for row, rest in split.changed]
        await runner.upsert_nodes(ns, L_EVIDENCE, rows)
    if split.emptied:
        await runner.delete_nodes(ns, L_EVIDENCE, split.emptied)


async def _leave_entity_evidence(runner: GraphPrimitives, ns: str, entity_id: str, split: _Split) -> None:
    """Take a merge's statement off the survivor's evidence, and recount the distinct sources its evidence keeps.

    The count is written before any row is changed or deleted, as _leave_evidence does, and the evidence was already
    carried to the restored entity.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param entity_id (str): the surviving entity.
    @param split (_Split): what _split_evidence found on it.
    @return (None): nothing.
    """
    await _ops._drop_witnesses(runner, ns, [entity_id])
    props = await runner.get_node(ns, L_ENTITY, entity_id)
    count = len(split.sources - {_ops.HAND.source_id})
    if props is not None and props.get("source_count") != count:
        await runner.upsert_nodes(
            ns, L_ENTITY, [(entity_id, {**props, "source_count": count})], extra_label=props["type"]
        )
    await _write_split(runner, ns, split)


async def _sibling_rewrites(
    runner: GraphPrimitives, ns: str, merge_id: str
) -> tuple[dict[tuple[str, str], list[dict[str, Any]]], list[dict[str, Any]], dict[str, list[dict[str, Any]]]]:
    """List what the other live merges rewrote onto each object, so an unmerge keeps one another merge still backs.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param merge_id (str): the merge being reverted.
    @return (tuple[...]): the originals each object's live sibling rewrites came from, by (kind, id); and the live
        sibling merges with their entries, for _forward_siblings.
    """
    live = [props for props in await scan_live_merges(runner, ns) if props["id"] != merge_id]
    entries = await _load_entries(runner, ns, live)
    out: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for props in live:
        for rw in _decode_merge(props, entries[props["id"]]).rewrites:
            if not rw.dropped:
                out.setdefault((rw.kind, rw.id), []).append(rw.original)
    return out, live, entries


def _backed_elsewhere(
    rw: MergeRewrite, rec: MergeRecord, siblings: dict[tuple[str, str], list[dict[str, Any]]]
) -> bool:
    """Whether another live merge rewrote a statement this merge did not onto the object this rewrite points at.

    A sibling with the same original as one of this merge's rewrites onto the object is the same statement seen
    through its other merged endpoint, which moves with this unmerge, so it does not keep the object.

    @param rw (MergeRewrite): a rewrite of the merge being reverted.
    @param rec (MergeRecord): the merge being reverted.
    @param siblings (dict[tuple[str, str], list[dict[str, Any]]]): what _sibling_rewrites found.
    @return (bool): whether the object stays for that merge.
    """
    own = [r.original for r in rec.rewrites if (r.kind, r.id) == (rw.kind, rw.id) and not r.dropped]
    return any(original not in own for original in siblings.get((rw.kind, rw.id), ()))


def _explained(before: Relation, stated: list[RelationInput], newest: Relation) -> bool:
    """Whether a relation version is what the statements, landing in some order, made of the version before.

    Each statement writes its event time and its properties over the earlier ones, so the event time and each property
    of the result come from one of the statements that gave it, and from the version before when none did.

    @param before (Relation): the version before the statements.
    @param stated (list[RelationInput]): the statements.
    @param newest (Relation): the version after them.
    @return (bool): True when nothing but the statements shaped it.
    """
    times = {to_iso(r.event_time) for r in stated} - {None}
    if to_iso(newest.event_time) not in (times or {to_iso(before.event_time)}):
        return False
    for key in {*before.properties, *newest.properties, *(k for r in stated for k in r.properties)}:
        said = [r.properties[key] for r in stated if key in r.properties]
        outcomes = [_ops._merge_props({}, {key: v}).get(key) for v in said] or [before.properties.get(key)]
        if not any(_ops._json_equal(newest.properties.get(key), o) for o in outcomes):
            return False
    return True


async def _undo_revision(
    runner: GraphPrimitives, ns: str, rec: MergeRecord, rw: MergeRewrite, evidence: list[dict[str, Any]]
) -> dict | None:
    """Put a relation that existed before the merge back to the version it had, when only the merge wrote after it.

    The versions the merge insert wrote carry its created_at. They are removed, and the version before them takes the
    place of the newest one, current or retired as it was, with any certification it had, only when nothing wrote after
    them, nothing certified their newest version, and the newest one is what the rewrites of every merge of that insert,
    reverted ones included, would have made of the version before, in some order. A version before them that was
    already retired stays retired as it was, unless someone wrote the relation by hand since. Otherwise a direct
    statement or a later write shaped the relation, and it stays as it is.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rec (MergeRecord): the merge being reverted.
    @param rw (MergeRewrite): one of its rewrites onto the existing relation.
    @param evidence (list[dict[str, Any]]): the relation's stored evidence rows.
    @return (dict | None): the newest edge row the undo removed, or None when it left the relation as it is.
    """
    edges = sorted(await _ops._typed_edge_versions(runner, ns, rw.id, _ops._is_relation_type), key=_ops._revision)
    wrote = [from_iso(e["props"]["created_at"]) == rec.created_at for e in edges]
    first = wrote.index(True) if True in wrote else 0
    if first == 0 or not all(wrote[first:]):
        return None
    before, newest = _ops._relation_of(edges[first - 1]), _ops._relation_of(edges[-1])
    rows = await _ops._paged(partial(runner.match_nodes, ns, L_MERGE, equals={"created_at": to_iso(rec.created_at)}))
    inserted = [rec, *(m for m in await decode_merges(runner, ns, rows) if m.id != rec.id)]
    stated = [
        RelationInput.model_validate(r.rewritten)
        for m in inserted
        for r in m.rewrites
        if (r.kind, r.id) == (rw.kind, rw.id) and r.existed and not r.dropped
    ]
    if newest.certifications or not _explained(before, stated, newest):
        return None
    hand = [r for r in evidence if _ops.is_hand(r) and _ops.hand_stands(r) and _ops.DIRECT in _ops.evidence_via(r)]
    if before.invalidated_at and any(
        cast(datetime, from_iso(r.get("direct_at") or r["created_at"])) > rec.created_at for r in hand
    ):
        return None
    kept = [(e["type"], e["from_id"], e["to_id"], e["props"]) for e in edges[: first - 1]]
    last, ended = edges[first - 1], edges[-1]["props"]
    ends = () if before.invalidated_at else ("is_current", "invalidated_at", "invalidated_by", "invalidated_known_at")
    ending = {k: ended.get(k) for k in ends}
    marks = before.certifications
    if marks and marks[-1].until == rec.created_at:
        history = [{"by": c.by, "at": to_iso(c.at), "until": to_iso(c.until), "note": c.note} for c in marks]
        history[-1]["until"] = None
        ending.update(certified_at=history[-1]["at"], certified_by=marks[-1].by, certifications_json=_dumps(history))
    kept.append((last["type"], last["from_id"], last["to_id"], {**last["props"], **ending}))
    await runner.create_edges(ns, L_ENTITY, L_ENTITY, kept)
    await runner.delete_edges(ns, rw.id, [_ops._revision(e) for e in edges[first:]])
    return edges[-1]


async def revise_restated(
    runner: GraphPrimitives, ns: str, source_id: str | None, preferences: list[Preference], at: datetime
) -> list[Preference]:
    """Give each preference an insert without a source restated unchanged its own version, when entities.merge wrote
    the current one over a retired one.

    Such a statement leaves no evidence, so without a version an unmerge could not tell it from the merge's write.
    Stating it once more changes nothing, since the current version is no longer the merge's.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param source_id (str | None): the insert's source, whose evidence already tells when there is one.
    @param preferences (list[Preference]): the stored versions of the preferences the insert stated.
    @param at (datetime): the insert time.
    @return (list[Preference]): the preferences, with each revised one in place of the merge's version.
    """
    if source_id is not None:
        return preferences
    revised: dict[str, Preference] = {}
    kept = {p.id: p for p in preferences if p.revision >= 2 and p.is_current and p.created_at != at}
    times = list({to_iso(p.created_at) for p in kept.values()})
    merges = await _ops._nodes_where(runner, ns, L_MERGE, "created_at", times, equals={"reason": "manual"})
    merged = {row["created_at"] for row in merges}
    for pref in kept.values():
        edge = await runner.get_current_edge(ns, pref.id) if to_iso(pref.created_at) in merged else None
        if edge is None:
            continue
        props = {**edge["props"], "revision": pref.revision + 1, "created_at": to_iso(at)}
        revised[pref.id] = await _ops._write_preference_version(
            runner, ns, edge["from_id"], edge["to_id"], pref.stance, props, retire=True
        )
    return [revised.get(p.id, p) for p in preferences]


async def _stated_since(runner: GraphPrimitives, ns: str, target_id: str, at: datetime) -> bool:
    """Whether a current source version stated a preference after a time, even when that changed nothing about it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param target_id (str): the preference id.
    @param at (datetime): the time.
    @return (bool): True when evidence was recorded, or its source version restored, after the time and still counts.
    """
    rows = await _evidence_rows(runner, ns, target_id)
    stored = await _ops._nodes_by_id(runner, ns, L_SOURCE_VERSION, _ops._dedup_list(r["source_version"] for r in rows))
    for row in rows:
        version = stored.get(row["source_version"], {})
        restored = _loads(version.get("replacements_json"), [{}])[-1].get("until")
        times = [from_iso(t) for t in (row.get("created_at"), restored) if t]
        if not version.get("replaced_by") and any(t > at for t in times if t is not None):
            return True
    return False


@dataclass
class _Spell:
    """A source's statement of a relation, from when it was made until its source dropped it, if it did."""

    row: dict[str, Any]
    start: str | None
    since: str
    until: str | None = None
    ended_at: str | None = None
    ended_by: str | None = None


def _spells(row: dict[str, Any], version: Mapping[str, Any]) -> list[_Spell]:
    """List the statements one evidence row records of a relation, each with how its source dropped it.

    @param row (dict[str, Any]): the stored evidence row.
    @param version (Mapping[str, Any]): its source version.
    @return (list[_Spell]): the statements, oldest first.
    """
    ends = [(d, d, row["source_version"]) for d in _ops.evidence_values(row).get("dropped", [])]
    ends += [(h["known_at"], h["at"], h["by"]) for h in _loads(version.get("replacements_json"), [])]
    return [
        _Spell(row, start, at, *min((e for e in ends if e[0] > at), default=()))
        for start, at in _ops.stated_starts(row)
    ]


def _ended_with(edge: Mapping[str, Any], versions: Mapping[str, Mapping[str, Any]], at: str) -> bool:
    """Whether a relation was retired along with a source version that retired itself and did not count until a time.

    @param edge (Mapping[str, Any]): the stored retired relation version.
    @param versions (Mapping[str, Mapping[str, Any]]): the stored source versions by id; an erased one is not there.
    @param at (str): the time.
    @return (bool): True when the version was still retired right before it, or its source was erased.
    """
    by = edge.get("invalidated_by") or ""
    if by not in versions:
        return _ops._by_source(by)
    return any(
        h["by"] == by
        and (h["at"], h["known_at"]) == (edge["invalidated_at"], edge["invalidated_known_at"])
        and h["known_at"] < at <= (h.get("until") or at)
        for h in _loads(versions[by].get("replacements_json"), [])
    )


async def _was_undone(runner: GraphPrimitives, ns: str, relation_id: str, since: datetime) -> bool:
    """Whether a relation is as it was before a merge and retired, as when an unmerge that stopped had put it back.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param relation_id (str): the relation.
    @param since (datetime): when the merge was made.
    @return (bool): True when it was retired, and nothing wrote it, since before the merge.
    """
    edge = await _ops._newest_edge(runner, ns, relation_id, _ops._is_relation_type)
    props = {} if edge is None else edge["props"]
    times = [props.get("created_at"), props.get("invalidated_known_at")]
    return all(t is not None and _parse_iso(t) < since for t in times)


async def _note_write(runner: GraphPrimitives, ns: str, merge_id: str) -> datetime:
    """Save the time of a write _state_again is about to make, so a retry of an unmerge cut off later takes it back.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param merge_id (str): the merge being reverted, whose record keeps the times until then.
    @return (datetime): the time to write with.
    """
    at = now()
    node = cast(dict, await runner.get_node(ns, L_MERGE, merge_id))
    plan = _loads(node.get("undo_json"), None) or {"at": to_iso(at), "parts": {}}
    undo = _dumps({**plan, "restated": [*plan.get("restated", []), to_iso(at)]})
    await runner.upsert_nodes(ns, L_MERGE, [(merge_id, {**node, "undo_json": undo})])
    return at


async def _take_back_writes(runner: GraphPrimitives, ns: str, relation_id: str, times: Collection[str]) -> None:
    """Delete the versions of a relation that an unmerge cut off later wrote with _state_again.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param relation_id (str): the relation.
    @param times (Collection[str]): when it wrote them, as _note_write saved.
    @return (None): nothing.
    """
    edges = await _ops._typed_edge_versions(runner, ns, relation_id, _ops._is_relation_type) if times else []
    if wrote := [_ops._revision(e) for e in edges if e["props"]["created_at"] in times]:
        await runner.delete_edges(ns, relation_id, wrote)


async def _state_again(
    runner: GraphPrimitives,
    ns: str,
    merge_id: str,
    relation_id: str,
    rows: list[dict[str, Any]],
    since: datetime,
    contradiction: str,
    caps: Mapping[str, Any] | None,
) -> None:
    """Write what sources stated of a relation since a merge again, once the undo put it back as retired.

    The merge had made the relation current, so those statements changed nothing. Written over the retired version, in
    the order they were made and with the same dates, they bring it back only where they would have without the merge,
    and settle its max_count endpoints as they would have. One its source dropped since is written too when a later one
    stands, as it can decide whether that one brings the relation back. None is written when none stands.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param merge_id (str): the merge being reverted.
    @param relation_id (str): the relation.
    @param rows (list[dict[str, Any]]): its evidence rows, read before the undo.
    @param since (datetime): when the merge was made.
    @param contradiction (str): "off", "warn", or "supersede".
    @param caps (Mapping[str, Any] | None): the schema's max_count limits, or None without a schema.
    @return (None): nothing.
    """
    rows = [r for r in rows if not _ops.is_hand(r) and _ops.DIRECT in _ops.evidence_via(r)]
    edge = await _ops._newest_edge(runner, ns, relation_id, _ops._is_relation_type)
    if edge is None or edge["props"]["is_current"]:
        return
    ids = [r["source_version"] for r in rows]
    versions = await _ops._nodes_by_id(runner, ns, L_SOURCE_VERSION, _ops._dedup_list(ids))
    spells = [s for row in rows for s in _spells(row, versions.get(row["source_version"], {}))]
    merged = to_iso(since) or ""
    made = [s for s in spells if s.since > merged]
    if all(s.until for s in made):
        return
    ids = [edge["props"].get("invalidated_by") or "", *(s.ended_by for s in made if s.ended_by)]
    versions |= await _ops._nodes_by_id(runner, ns, L_SOURCE_VERSION, _ops._dedup_list(ids))
    steps = [(s.since, 0, s) for s in made] + [(s.until, 1, s) for s in made if s.until]
    for at, ends, spell in sorted(steps, key=lambda step: (*step[:2], step[2].row["id"])):
        edge = cast(dict, await _ops._newest_edge(runner, ns, relation_id, _ops._is_relation_type))
        ended = edge["props"]
        if ends:
            if ended["is_current"] and not any(s.since <= at and (s.until is None or s.until > at) for s in spells):
                dropped = await _note_write(runner, ns, merge_id)
                await _ops.retire_relations(
                    runner, ns, [(edge, spell.ended_by, _parse_iso(cast(str, spell.ended_at)))], dropped
                )
                if contradiction == "supersede":
                    await _ops.restore_stated(runner, ns, "", [relation_id], [], caps, dropped)
            continue
        values = _ops.evidence_values(spell.row)
        stated = RelationInput(
            id=relation_id,
            from_entity=edge["from_id"],
            type=edge["type"],
            to_entity=edge["to_id"],
            properties={} if values.get("moved") else values.get("properties", {}),
            event_time=from_iso(spell.start),
        )
        await _ops.upsert_relations(
            runner,
            ns,
            [(stated, [])],
            default_event_time=None,
            created_at=await _note_write(runner, ns, merge_id),
            contradiction=contradiction,
            caps=caps,
            returned={relation_id} if at in values.get("returned", []) else (),
            resaved={relation_id} if _ended_with(ended, versions, at) else (),
        )


async def _undo_preference(runner: GraphPrimitives, ns: str, rec: MergeRecord, rw: MergeRewrite) -> list[dict]:
    """Retire again a preference that was retired before entities.merge made it current, when nothing stated it since.

    Such a merge writes alone, so a version with its created_at is its own. Versions of such merges that were already
    reverted go as well, so the order of the unmerges does not matter. A merge an insert made is left alone, since
    the same insert may have stated the preference directly and its evidence does not tell.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rec (MergeRecord): the merge being reverted.
    @param rw (MergeRewrite): one of its rewrites onto the existing preference.
    @return (list[dict]): the versions it removed while the preference stays retired, else none.
    """
    edges = sorted(await _ops._typed_edge_versions(runner, ns, rw.id, _ops._is_preference_type), key=_ops._revision)
    kept = list(edges)
    while kept and not kept[-1]["props"].get("invalidated_at"):
        wrote = {"created_at": kept[-1]["props"]["created_at"], "reason": "manual"}
        merges = await _ops._paged(partial(runner.match_nodes, ns, L_MERGE, equals=wrote))
        if not any(m["id"] == rec.id or m.get("reverted_at") for m in merges):
            return []
        kept.pop()
    if not kept or kept == edges:
        return []
    if await _stated_since(runner, ns, rw.id, _parse_iso(edges[len(kept)]["props"]["created_at"])):
        return []
    last = kept[-1]
    invalidator = last["props"].get("invalidated_by")
    known = last["props"].get("invalidated_known_at")
    if invalidator and known and not await _ops.preference_exists(runner, ns, invalidator):
        rows = await _ops._paged(partial(runner.match_nodes, ns, L_MERGE, equals={"created_at": known}))
        merges = await decode_merges(runner, ns, rows)
        reverted = any(
            m.reverted_at and any(r.kind == "preference" and r.id == invalidator for r in m.rewrites) for m in merges
        )
        current = await _ops._paged(
            partial(
                runner.match_edges,
                ns,
                from_label=L_PROFILE,
                to_label=None,
                current_only=True,
                equals={"subject_entity": last["props"]["subject_entity"], "key": last["props"]["key"]},
            )
        )
        rival = any(
            _ops._is_preference_type(e["type"])
            and e["props"].get("value_entity") == last["props"].get("value_entity")
            and e["type"] != last["type"]
            for e in current
        )
        if reverted and not rival:
            last = {
                **last,
                "props": {
                    **last["props"],
                    "is_current": True,
                    "invalidated_at": None,
                    "invalidated_by": None,
                    "invalidated_known_at": None,
                },
            }
            kept[-1] = last
    await runner.create_edges(
        ns, L_PROFILE, L_ENTITY, [(e["type"], e["from_id"], e["to_id"], e["props"]) for e in kept]
    )
    await runner.delete_edges(ns, rw.id, [_ops._revision(e) for e in edges[len(kept) :]])
    return [] if last["props"].get("is_current") else edges[len(kept) :]


async def _withdrawal(
    runner: GraphPrimitives, ns: str, rows: list[dict[str, Any]]
) -> tuple[str, datetime, datetime] | None:
    """The source version that withdrew the last of a relation's evidence, when every record was replaced.

    Evidence recorded by hand has no stored version and always counts, as in _ops.replace_source.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rows (list[dict[str, Any]]): the stored evidence nodes of a relation.
    @return (tuple[str, datetime, datetime] | None): the replacing version, when it replaced, and when the last
        replacement was stored, or None when any record stands.
    """
    rows = [r for r in rows if r["source_version"] != _ops.ENDED.source_version or _ops.hand_stands(r)]
    stored = await _ops._nodes_by_id(runner, ns, L_SOURCE_VERSION, _ops._dedup_list(r["source_version"] for r in rows))
    marks = [stored.get(r["source_version"], {}) for r in rows]
    if not marks or not all(m.get("replaced_by") for m in marks):
        return None
    last = max(marks, key=lambda m: m["replaced_at"])
    stored_at = [_loads(m.get("replacements_json"), [{}])[-1].get("known_at") or m["replaced_at"] for m in marks]
    return last["replaced_by"], _parse_iso(last["replaced_at"]), max(map(_parse_iso, stored_at))


async def _stood_at(runner: GraphPrimitives, ns: str, rid: str, at: datetime) -> datetime | None:
    """The last time a relation is known to have been current on its own around a merge.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rid (str): the relation id.
    @param at (datetime): when a merge was stored.
    @return (datetime | None): when its current version was stored if that is after the merge, else at, or None when
        the relation was retired or not stored just before the merge.
    """
    versions = await _ops.list_relation_versions(runner, ns, rid, newest_first=True)
    if versions and versions[0].is_current and versions[0].created_at > at:
        return versions[0].created_at
    before = next((v for v in versions if v.created_at < at), None)
    return None if before is None or before.invalidated_at is not None else at


def _moved_to(rw: MergeRewrite, new_id: str, rewritten: dict[str, Any], existed: bool) -> MergeRewrite:
    """The rewrite that records where an unmerge put the object a merge rewrite moved.

    @param rw (MergeRewrite): the replayed rewrite.
    @param new_id (str): the restored object's id.
    @param rewritten (dict[str, Any]): the restored object as written.
    @param existed (bool): whether that object was stored before the unmerge wrote it.
    @return (MergeRewrite): the rewrite at its new location.
    """
    return rw.model_copy(update={"id": new_id, "rewritten": rewritten, "existed": existed, "dropped": False})


def _forward(
    rw: MergeRewrite,
    moved: list[tuple[MergeRewrite, MergeRewrite]],
    restored: dict[str, str],
    handed: set[tuple[str, str]],
) -> MergeRewrite:
    """Point one rewrite of another merge at where an unmerge put the object it shares with that merge.

    @param rw (MergeRewrite): a rewrite of a still-live merge.
    @param moved (list[tuple[MergeRewrite, MergeRewrite]]): each rewrite the unmerge replayed, with its new location.
    @param restored (dict[str, str]): the relation ids the unmerge deleted, each to the relation it moved them to.
    @param handed (set[tuple[str, str]]): (kind, id) of each object the unmerged merge created and left in place
        because another merge or a direct statement still backs it.
    @return (MergeRewrite): the rewrite to keep on that merge.
    """
    for old, new in moved:
        if (rw.kind, rw.id, rw.original) == (old.kind, old.id, old.original):
            return new
    if rw.existed and (rw.kind, rw.id) in handed:
        return rw.model_copy(update={"existed": False})
    steps = rw.rewritten.get("steps")
    if rw.kind == "decision" and isinstance(steps, list) and any(s in restored for s in steps):
        return rw.model_copy(update={"rewritten": {**rw.rewritten, "steps": [restored.get(s, s) for s in steps]}})
    return rw


async def _forward_siblings(
    runner: GraphPrimitives,
    ns: str,
    merge_id: str,
    moved: list[tuple[MergeRewrite, MergeRewrite]],
    restored: dict[str, str],
    handed: set[tuple[str, str]],
    live: list[dict[str, Any]] | None = None,
    entries: dict[str, list[dict[str, Any]]] | None = None,
) -> None:
    """Update the live merges that share a rewrite with an unmerged one, so unmerging them later replays exactly.

    Merges from one insert can rewrite the same relation, preference, or decision (both endpoints merged, say).
    Once one is unmerged that object lives somewhere new, so the other merges record that location, whether it
    existed before, and the restored entity id, and undo from there. An object the unmerged merge created and left
    in place for another merge is that merge's to undo now, so its rewrite stops saying the object already existed.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param merge_id (str): the merge being reverted.
    @param moved (list[tuple[MergeRewrite, MergeRewrite]]): each rewrite the unmerge replayed, with its new location.
    @param restored (dict[str, str]): the relation ids the unmerge deleted, each to the relation it moved them to.
    @param handed (set[tuple[str, str]]): (kind, id) of each object the unmerged merge created and left in place.
    @param live (list[dict[str, Any]] | None): optional cached live merges.
    @param entries (dict[str, list[dict[str, Any]]] | None): optional cached entries.
    @return (None): nothing.
    """
    if live is None:
        live = [props for props in await scan_live_merges(runner, ns) if props["id"] != merge_id]
    if entries is None:
        entries = await _load_entries(runner, ns, live)
    for props in live:
        sib = _decode_merge(props, entries[props["id"]])
        rewrites = [_forward(rw, moved, restored, handed) for rw in sib.rewrites]
        if rewrites != sib.rewrites:
            await runner.lock_node(ns, L_MERGE, sib.id)
            updated = sib.model_copy(update={"rewrites": rewrites})
            await _write_merges(runner, ns, [updated], entries, {sib.id: props.get("move_id")})


def _later_merges(
    rec: MergeRecord, live: list[dict[str, Any]], entries: dict[str, list[dict[str, Any]]]
) -> list[MergeRecord]:
    """The live merges made after one merge that absorbed its survivor or moved an object it rewrote, newest first.

    @param rec (MergeRecord): the merge being reverted.
    @param live (list[dict[str, Any]]): the other live merge records.
    @param entries (dict[str, list[dict[str, Any]]]): their entry rows.
    @return (list[MergeRecord]): the merges to unmerge before it.
    """
    wrote = {(rw.kind, rw.id) for rw in rec.rewrites if not rw.dropped}
    out = []
    for props in live:
        later = _decode_merge(props, entries[props["id"]])
        if later.created_at <= rec.created_at:
            continue
        if later.absorbed_id == rec.survivor_id or any(
            (k[0], k[2]) in wrote for k in map(_rewrite_key, later.rewrites)
        ):
            out.append(later)
    return sorted(out, key=lambda m: m.created_at, reverse=True)


async def _stays_retired(runner: GraphPrimitives, ns: str, latest: Relation) -> bool:
    """Whether a moved relation goes back retired: relations.end ended it, or a replaced source retired it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param latest (Relation): its newest version before the unmerge.
    @return (bool): True when it stays retired.
    """
    return latest.invalidated_by is None or await runner.node_exists(ns, L_SOURCE_VERSION, latest.invalidated_by)


async def _undo_aliases(
    runner: GraphPrimitives, ns: str, rec: MergeRecord
) -> tuple[list[str], list[str], list[tuple[str, dict[str, Any]]]]:
    """Plan the survivor's aliases without a merge, and what its other live merges then added and respelled.

    An alias the merge brought goes and one it respelled comes back, unless it was removed since. Where another live
    merge brought the same alias in any case, the survivor keeps it as that merge spells it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rec (MergeRecord): the merge being undone.
    @return (tuple[list[str], list[str], list[tuple[str, dict[str, Any]]]]): the aliases to give the survivor, those to
        take off, and the changed merge rows.
    """
    survivor = decode_entity(cast(dict, await runner.get_node(ns, L_ENTITY, rec.survivor_id)))
    touched = {casefold(a) for a in rec.added_aliases if a in survivor.aliases}
    back = [a for a in rec.replaced_aliases if casefold(a) in touched]
    aliases = [*(a for a in survivor.aliases if a not in rec.added_aliases), *back]
    rows = await _ops._nodes_where(runner, ns, L_MERGE, "survivor_id", [rec.survivor_id])
    changed = []
    for row in sorted(rows, key=lambda m: (m["created_at"], m["id"])):
        if row["id"] == rec.id or row.get("reverted_at") is not None:
            continue
        absorbed = _stored_json(row, "absorbed_json", {}, dict)
        brought = [_ops._clean_text(a) for a in (absorbed.get("name") or "", *(absorbed.get("aliases") or ()))]
        names = _ops._alias_list(survivor.name, [*aliases, *(a for a in brought if casefold(a) in touched)])
        lists = {
            "added_aliases_json": (a for a in names if a not in aliases),
            "replaced_aliases_json": (a for a in aliases if a not in names),
        }
        held = {key: _stored_json(row, key, [], list) for key in lists}
        held["replaced_aliases_json"] = [a for a in held["replaced_aliases_json"] if a not in rec.added_aliases]
        changed.append((row["id"], {**row, **{k: _dumps(_ops._dedup_list([*held[k], *lists[k]])) for k in lists}}))
        aliases = names
    given = [a for a in aliases if a not in survivor.aliases]
    return given, [a for a in survivor.aliases if a not in aliases], changed


async def unmerge(
    runner: GraphPrimitives,
    ns: str,
    merge_id: str,
    caps: Mapping[str, Any] | None = None,
    contradiction: str = "off",
) -> UnmergeResult:
    """Reverse one merge: recreate the absorbed entity, drop what it added to the survivor, and move references back.

    The record is replayed exactly: the absorbed entity gets back the created_at of the merge and the evidence the
    merge wrote on the survivor, which restores its source_count and leaves the survivor the evidence it had without
    the merge, a relation the merge dropped as a self-loop is restored with the evidence its rewrite recorded, and a
    relation the merge created on the survivor is removed with all its
    versions, and its original is written back as the current relation of the absorbed entity, or retired again when
    a replaced source retired or relations.end ended its last version, so an unmerge never reasserts a withdrawn fact,
    while one stated by hand after its source withdrew it stays current; one a contradiction
    retired comes back current, since the conflict came from the merged identity. Each evidence row records the
    merges whose rewrite wrote it, so the restored relation takes exactly the rows this merge carried, and a survivor
    relation that a direct statement or another live merge still backs stays, with its other evidence, its recounted
    source_count, and its decision steps. A relation that existed before the merge goes back to the revision it had
    when only the merge wrote after it, and a survivor relation or preference a removed one retired is current again. An
    object an earlier rewrite of this merge created is this merge's to undo even where a repeat of the merge recorded
    it as existing. A restored relation that keeps the explicit id of the redirected one takes all of its evidence,
    and the redirected edge is deleted before the id is written again. Each restored relation is returned once, as
    stored after the last write. A merge whose moved relation is certified is refused until it is uncertified, since
    the mark verified other endpoints. A retired relation the merge moved goes back with the versions and evidence the
    merge carried, and what was stated on the survivor since stays there as a history of its own. A decision step on a
    moved retired relation follows it back. An endpoint whose own merge is still live keeps pointing at that merge's
    survivor, and that merge is updated to undo from the new location, so unmerging every merge of an insert, in any
    order, restores the relations it would have written without them. Restored relations are written with contradiction
    checks off, so an unmerge never warns about another relation, and supersedes one only when a source stated a
    relation since that the merge had made current again (see _state_again).

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param merge_id (str): the merge record id.
    @param caps (Mapping[str, Any] | None): the schema's max_count limits, or None without a schema.
    @param contradiction (str): the mode statements made since the merge are settled under.
    @return (UnmergeResult): the reverted record, the recreated entity, the survivor, and what was moved back.
    """
    _ids._require_str("merge id", merge_id, "merge_id")
    await runner.lock_node(ns, L_MERGE, merge_id)
    props = await runner.get_node(ns, L_MERGE, merge_id)
    if props is None:
        raise NotFoundError(
            "EntityMerge",
            merge_id,
            f"EntityMerge {merge_id!r} does not exist in namespace {ns!r}; "
            "unmerge takes a merge id (entitymerge:...), which entities.merges lists",
        )
    entries = (await _load_entries(runner, ns, [props]))[merge_id]
    rec = _decode_merge(props, entries)
    if rec.reverted_at is not None:
        raise ValidationError(
            f"merge {merge_id!r} was already reverted at {json_iso(rec.reverted_at)}", code="merge_reverted"
        )
    full = rec
    moved_back = [rw for rw in rec.rewrites if rw.retired]
    rec = rec.model_copy(update={"rewrites": [rw for rw in rec.rewrites if not rw.retired]})
    created = {(rw.kind, rw.id) for rw in rec.rewrites if not (rw.existed or rw.dropped)}
    rewrites = [
        rw.model_copy(update={"existed": False}) if rw.existed and (rw.kind, rw.id) in created else rw
        for rw in rec.rewrites
    ]
    rec = rec.model_copy(update={"rewrites": rewrites})
    siblings, live_merges, live_entries = await _sibling_rewrites(runner, ns, rec.id)
    later = _later_merges(full, live_merges, live_entries)
    if later:
        raise ValidationError(
            f"merge {merge_id!r} cannot be undone yet: the later merge {later[0].id!r} "
            f"({later[0].absorbed_id} into {later[0].survivor_id}) moved what it wrote; unmerge {later[0].id!r} first",
            code="merge_order",
            field="merge_id",
        )
    earlier = {m["id"] for m in live_merges if _decode_merge(m).created_at < rec.created_at}
    history: dict[str, list[Relation]] = {}
    for rw in rec.rewrites:
        if rw.kind == "relation" and not rw.existed and not rw.dropped:
            history[rw.id] = await _ops.list_relation_versions(runner, ns, rw.id, newest_first=True)
            if history[rw.id] and history[rw.id][0].is_current and history[rw.id][0].certified_at is not None:
                raise ValidationError(
                    f"relation {rw.id} is certified by {history[rw.id][0].certified_by!r}, and unmerging "
                    f"{merge_id!r} would change it",
                    code="relation_certified",
                )
    absorbed_id = rec.absorbed_id
    back = [rw for rw in moved_back if rw.kind == "relation"]
    found = await _ops._relation_versions(runner, ns, [rw.id for rw in back])
    for rw in back:
        newest = max(found.get(rw.id, []), key=_ops._revision, default=None)
        if newest is not None and (rel := _ops._relation_of(newest)).is_current and rel.certified_at is not None:
            raise ValidationError(
                f"relation {rw.id} is certified by {rel.certified_by!r}, and unmerging {merge_id!r} would change it",
                code="relation_certified",
            )
    for rw in moved_back:
        if await _restore_taken(runner, ns, rw, absorbed_id, rec.created_at):
            raise ConflictError(rw.kind.capitalize(), str(rw.original["id"]))
    at = now()
    for rw in (rw for rw in moved_back if rw.kind == "preference"):
        found[rw.id] = await _stored_versions(runner, ns, rw.kind, rw.id)
    planned = [await _part_retired(runner, ns, rw, found.get(rw.id, []), rec.id) for rw in moved_back]
    planned = [part for part in await _planned(runner, ns, props, planned, at) if part.back]
    parts = [part for part in planned if part.rw.kind == "relation"]
    back = [part.rw for part in parts]
    owned = _split_evidence(await _evidence_rows(runner, ns, rec.survivor_id), rec.id, rec.id, earlier)
    exists = partial(runner.node_exists, ns, L_ENTITY)

    absorbed = EntityInput.model_validate({**rec.absorbed, "id": absorbed_id})
    held = await _ops.get_entity(runner, ns, absorbed_id)
    if held is not None and not held.placeholder:
        absorbed = absorbed.model_copy(
            update={
                "external_ids": {**absorbed.external_ids, **held.external_ids},
                "properties": {**absorbed.properties, **held.properties},
            }
        )
    made_at = at if held is not None else rec.created_at
    restoring = [str(rw.original["id"]) for rw in rec.rewrites if rw.kind == "relation"]
    await _ops._drop_witnesses(runner, ns, [absorbed_id, *restoring])
    survivor_marks = _ops.alias_marks(await runner.get_node(ns, L_ENTITY, rec.survivor_id))
    brought = survivor_marks.get("merged", {}).get(rec.id, {})
    [entity] = await _ops.upsert_entities(
        runner,
        ns,
        [absorbed],
        evidence=[ev for ev, *_ in owned.carried],
        created_at=made_at,
        via={absorbed_id: [statements for _, statements, _ in owned.carried]},
        values={absorbed_id: [values for *_, values in owned.carried]},
        marks={absorbed_id: brought},
    )
    await _leave_entity_evidence(runner, ns, rec.survivor_id, owned)
    refs = {
        rw.id: _rid_of(RelationInput.model_validate(rw.original))
        for rw in rec.rewrites
        if rw.kind == "relation" and not (rw.existed or rw.dropped)
    }
    returned = {rw.id: str(rw.original["id"]) for rw in back}
    staying = {part.rw.id: part.stay_id for part in parts if part.stay}
    steps_to = {rid: staying.get(rid, original) for rid, original in returned.items()}
    stepping = await _ops._traces_touching_relations(runner, ns, list(returned))
    traced = {rw.id for rw in rec.rewrites if rw.kind == "decision" and not rw.existed}
    moves = [(part.rw, part.back) for part in parts]
    await _move_retired(runner, ns, moves, {rec.survivor_id: absorbed_id}, True, refs)
    await _part_evidence(runner, ns, parts)
    await _keep_stated(runner, ns, parts, rec.created_at)
    await _ops._repoint_steps(runner, ns, stepping.keys() & traced, returned)
    await _ops._repoint_steps(runner, ns, stepping.keys() - traced, steps_to)
    stances = [part for part in planned if part.rw.kind == "preference"]
    originals = {
        rw.id: PreferenceInput.model_validate(rw.original)
        for rw in rec.rewrites
        if rw.kind == "preference" and not (rw.existed or rw.dropped)
    }
    prefs = {
        pid: p.id or _ids.preference_id(p.subject_entity, p.stance, p.key, p.value_entity)
        for pid, p in originals.items()
    }
    stances_back = [(part.rw, part.back) for part in stances]
    await _move_retired_preferences(runner, ns, stances_back, rec.survivor_id, absorbed_id, rec.created_at, True, prefs)
    await _part_evidence(runner, ns, stances)
    await _keep_stated(runner, ns, stances, rec.created_at)

    async def end(original: str | None, rewritten: str | None) -> str | None:
        """The reference a restored object takes: the absorbed id where the original named it, else the rewritten one.

        An original reference to another absorbed entity that has since been restored is kept as well.

        @param original (str | None): the reference as first inserted.
        @param rewritten (str | None): the reference as written after the merge.
        @return (str | None): the reference to restore.
        """
        if original is None or original in (absorbed_id, rewritten):
            return original
        return original if await exists(original) else rewritten

    restored: dict[str, str] = {}
    deleted = {rid: new for rid, new in returned.items() if rid not in staying}
    orig_restored: dict[str, str] = {}
    moved: list[tuple[MergeRewrite, MergeRewrite]] = []
    handed: set[tuple[str, str]] = set()
    gone: list[dict[str, Any]] = []
    undone: list[dict[str, Any]] = []
    restate: dict[str, list[dict[str, Any]]] = {}
    restated = (_loads(props.get("undo_json"), None) or {}).get("restated", [])
    superseded: list[str] = []
    stood: dict[str, datetime] = {}
    relations = []
    for rw in (r for r in rec.rewrites if r.kind == "relation"):
        original, rewritten = RelationInput.model_validate(rw.original), RelationInput.model_validate(rw.rewritten)
        source = cast(str, await end(original.from_entity, rewritten.from_entity))
        target = cast(str, await end(original.to_entity, rewritten.to_entity))
        versions = history.get(rw.id, [])
        if not (await exists(source) and await exists(target)):
            continue
        properties, event_time = dict(original.properties), original.event_time
        if versions:
            properties, event_time = versions[0].properties, versions[0].event_time
        rows = await _evidence_rows(runner, ns, rw.id)
        statement = _statement_of(rw, rec.id)
        split = _split_evidence(rows, statement, rec.id, earlier)
        stated = _ops.stated_values(properties)
        if rw.dropped and rw.evidence_via:
            split.carried = [(ev, via, stated) for ev, via in _evidence_with_via(rw)]
        elif rw.dropped:
            back_via = [_ops.via_of(m for m in statement.split() if m != rec.id)]
            split.carried = [(ev, back_via, stated) for ev in rw.evidence]
        back = RelationInput(
            id=original.id,
            from_entity=source,
            type=original.type,
            to_entity=target,
            properties=properties,
            event_time=event_time,
        )
        back_id = back.id or _ids.relation_id(back.from_entity, back.type, back.to_entity)
        touching: dict[str, set[str]] = {}
        reused = back_id == rw.id and not rw.dropped
        kept = not reused and (rw.existed or bool(split.sources) or _backed_elsewhere(rw, rec, siblings))
        if kept and not rw.existed:
            handed.add((rw.kind, rw.id))
        if reused:
            split.carried = [
                (
                    decode_evidence(r),
                    _ops._dedup_list(
                        _ops.via_of(m for m in s.split() if m != rec.id) if _carries(s, statement, earlier) else s
                        for s in _ops.evidence_via(r)
                    ),
                    _ops.evidence_values(r),
                )
                for r in rows
            ]
            touching = await _ops._traces_touching_relations(runner, ns, [rw.id])
            gone.append(await _ops._newest_edge(runner, ns, rw.id, _ops._is_relation_type))
            if versions:
                await _ops.clear_pending_tombstones(
                    runner, ns, "relation", {rw.id: min(v.created_at for v in versions)}
                )
            await runner.delete_edges(ns, rw.id)
            await _ops._delete_evidence(runner, ns, rw.id)
            deleted[rw.id] = rw.id
        for rid in {rw.id, back_id}:
            await _take_back_writes(runner, ns, rid, restated)
        existed = await _ops.relation_exists(runner, ns, back_id)
        [rel] = await _ops.upsert_relations(
            runner,
            ns,
            [(back, [ev for ev, *_ in split.carried])],
            default_event_time=None,
            created_at=at,
            contradiction="off",
            via=[[statements for _, statements, _ in split.carried]],
            values=[[values for *_, values in split.carried]],
        )
        if kept:
            if (
                rw.existed
                and not split.sources.intersection(rec.source_ids)
                and not _backed_elsewhere(rw, rec, siblings)
            ):
                edge = await _undo_revision(runner, ns, rec, rw, rows)
                if edge is not None:
                    undone.append(edge)
                if edge["props"]["is_current"] if edge else await _was_undone(runner, ns, rw.id, rec.created_at):
                    restate[rw.id] = rows
            await _leave_evidence(runner, ns, rw.id, split)
        elif versions and not reused:
            handed.discard((rw.kind, rw.id))
            touching = await _ops._traces_touching_relations(runner, ns, [rw.id])
            gone.append(await _ops._newest_edge(runner, ns, rw.id, _ops._is_relation_type))
            await _ops.clear_pending_tombstones(runner, ns, "relation", {rw.id: min(v.created_at for v in versions)})
            await _ops._delete_evidence(runner, ns, rw.id)
            await runner.delete_edges(ns, rw.id)
            deleted[rw.id] = rel.id
        withdrawn = versions and not versions[0].is_current and not existed
        if withdrawn and await _stays_retired(runner, ns, versions[0]):
            edge = cast(dict, await runner.get_current_edge(ns, rel.id))
            [rel] = await _ops.retire_relations(
                runner, ns, [(edge, versions[0].invalidated_by, versions[0].invalidated_at)], at
            )
        elif withdrawn:
            superseded.append(rel.id)
        stood.setdefault(rel.id, rec.created_at)
        if versions and versions[0].is_current and not kept:
            stood[rel.id] = max(stood[rel.id], versions[0].created_at)
        restored[rw.id] = rel.id
        orig_restored[_rid_of(original)] = rel.id
        relations.append(rel)
        moved.append((rw, _moved_to(rw, rel.id, _dump(back, exclude=_UNRECORDED), existed)))
        await _ops._repoint_steps(runner, ns, touching, deleted)

    for rid in dict.fromkeys([*restored.values(), *restored]):
        edge = await runner.get_current_edge(ns, rid)
        cut = None
        if edge is not None and edge["props"].get("certified_at") is None:
            cut = await _withdrawal(runner, ns, await _evidence_rows(runner, ns, rid))
        if cut is not None:
            by, ended_at, stored_at = cut
            since = stood.get(rid) or await _stood_at(runner, ns, rid, rec.created_at)
            if since is not None and stored_at < since:
                continue
            [ended] = await _ops.retire_relations(runner, ns, [(cast(dict, edge), by, ended_at)], at)
            relations = [ended if r.id == rid else r for r in relations]

    preferences = []
    removed: list[dict[str, Any]] = []
    revised: list[dict[str, Any]] = []
    for rw in (r for r in rec.rewrites if r.kind == "preference"):
        original, rewritten = PreferenceInput.model_validate(rw.original), PreferenceInput.model_validate(rw.rewritten)
        subject = cast(str, await end(original.subject_entity, rewritten.subject_entity))
        value = cast(str, await end(original.value_entity, rewritten.value_entity))
        about = await end(original.about_entity, rewritten.about_entity)
        if not (await exists(subject) and await exists(value)):
            continue
        current = await _ops.get_preference(runner, ns, rw.id)
        versions = await _ops._typed_edge_versions(runner, ns, rw.id, _ops._is_preference_type)
        latest = max(versions, key=_ops._revision) if versions else None
        if current is None and latest is not None:
            by = latest["props"].get("invalidated_by")
            if not by or not await _ops.preference_exists(runner, ns, by):
                latest = None
        values = {"strength": original.strength, "properties": original.properties, "event_time": original.event_time}
        if latest is not None and not rw.existed:
            removed_edge = await runner.get_current_edge(ns, rw.id) if current is not None else latest
            current = current or _ops._preference_of(latest)
            values = {"strength": current.strength, "properties": current.properties, "event_time": current.event_time}
            if _backed_elsewhere(rw, rec, siblings):
                handed.add((rw.kind, rw.id))
            else:
                removed.append(cast(dict, removed_edge))
                await runner.delete_edges(ns, rw.id)
        elif rw.existed and not _backed_elsewhere(rw, rec, siblings):
            revised.extend(await _undo_preference(runner, ns, rec, rw))
        back = PreferenceInput(
            id=original.id,
            subject_entity=subject,
            stance=original.stance,
            key=original.key,
            value_entity=value,
            about_entity=about if about is None or await exists(about) else None,
            **values,
        )
        pid = back.id or _ids.preference_id(back.subject_entity, back.stance, back.key, back.value_entity)
        existed = await _ops.preference_exists(runner, ns, pid)
        [pref] = await _ops.upsert_preferences(runner, ns, [back], default_event_time=None, created_at=at, settle=False)
        preferences.append(pref)
        moved.append((rw, _moved_to(rw, pref.id, _dump(back), existed)))
    await _ops.reinstate_stances(runner, ns, removed)
    await _ops.reinstate_stances(runner, ns, revised, own=True)
    restored.update(returned)
    orig_restored.update((rid, rid) for rid in returned.values())

    decisions = []
    left_behind: list[tuple[str, set[str]]] = []
    decision_rws = [r for r in rec.rewrites if r.kind == "decision"]
    dropped_sibling_ids: set[str] = set()
    sibling_step_map: dict[str, str] = {}
    if decision_rws:
        for props in live_merges:
            sib = _decode_merge(props, live_entries[props["id"]])
            for srw in sib.rewrites:
                if srw.kind == "relation":
                    sorig_id = _rid_of(RelationInput.model_validate(srw.original))
                    if srw.dropped:
                        dropped_sibling_ids.add(sorig_id)
                    else:
                        sibling_step_map[sorig_id] = restored.get(srw.id, srw.id)

    for rw in decision_rws:
        original = DecisionTraceInput.model_validate(rw.original)
        rewritten = DecisionTraceInput.model_validate(rw.rewritten)
        actor = await end(original.actor_entity, rewritten.actor_entity)
        outcome = await end(original.outcome_entity, rewritten.outcome_entity)
        steps = [restored.get(s, s) for s in rewritten.steps]
        current = await _ops.get_trace(runner, ns, rw.id)
        same = rw.id == (original.id or _ids.decision_id(original.actor_entity, original.title))
        own = current if same or not rw.existed else None
        if own is not None:
            if own.actor_entity != rewritten.actor_entity:
                actor = own.actor_entity
            if own.outcome_entity != rewritten.outcome_entity:
                outcome = own.outcome_entity
        step_inputs = original.steps
        if own is not None:
            current_steps = [restored.get(s.relation_id, s.relation_id) for s in own.steps]
            if current_steps != steps:
                step_inputs = current_steps
            steps = current_steps
        if (actor is not None and not await exists(actor)) or (outcome is not None and not await exists(outcome)):
            continue
        if not all([await _ops.relation_exists(runner, ns, s) for s in steps]):
            continue
        base = original
        if own is not None:
            base = original.model_copy(
                update={
                    "title": own.title,
                    "summary": own.summary,
                    "rationale": own.rationale,
                    "status": own.status,
                    "event_time": own.event_time,
                }
            )
            if not rw.existed and _backed_elsewhere(rw, rec, siblings):
                handed.add((rw.kind, rw.id))
        later = rewritten.alternative_entities
        alternatives = [
            await end(o, later[i] if i < len(later) else None) for i, o in enumerate(original.alternative_entities)
        ]
        stored = _ops._dedup_list(rewritten.alternative_entities)
        if own is not None and own.alternative_entities != stored:
            alternatives = list(own.alternative_entities)
        restored_steps = []
        for s in step_inputs:
            if s in dropped_sibling_ids and s not in orig_restored:
                continue
            if s in orig_restored:
                restored_steps.append(orig_restored[s])
            elif s in sibling_step_map:
                restored_steps.append(sibling_step_map[s])
            elif s in restored:
                restored_steps.append(restored[s])
            elif await _ops.relation_exists(runner, ns, s):
                restored_steps.append(s)
        back = base.model_copy(
            update={
                "steps": restored_steps,
                "actor_entity": actor,
                "outcome_entity": outcome,
                "alternative_entities": [a for a in alternatives if a is not None and await exists(a)],
            }
        )
        tid = back.id or _ids.decision_id(back.actor_entity, back.title)
        replaced = not rw.existed and (rw.kind, rw.id) not in handed
        existed = not (replaced and current is not None and tid == rw.id) and await runner.node_exists(ns, L_TRACE, tid)
        if not existed and not replaced:
            await _copy_decision_evidence(runner, ns, rw, tid, at)
        trace = await _ops.upsert_trace(
            runner,
            ns,
            tid=back.id,
            title=back.title,
            step_rel_ids=back.steps,
            actor_entity=back.actor_entity,
            summary=back.summary,
            rationale=back.rationale,
            outcome_entity=back.outcome_entity,
            alternative_entities=back.alternative_entities,
            status=back.status or "completed",
            event_time=back.event_time,
            created_at=own.created_at if own is not None else at,
            updated_at=at,
        )
        decisions.append(trace)
        moved.append((rw, _moved_to(rw, trace.id, _dump(back), existed)))
        if replaced and tid != rw.id:
            touched = await _ops._traces_touching_relations(runner, ns, back.steps)
            if current is not None or touched.get(rw.id):
                left_behind.append((rw.id, touched.get(rw.id, set())))

    left = [(rw, to) for rw, to in moved if rw.kind != "relation" and not rw.existed]
    await _move_evidence(runner, ns, {rw.id: to.id for rw, to in left if (rw.kind, rw.id) not in handed})
    stated = {rw.id for rw in rec.rewrites if rw.kind != "relation"} | {to.id for _, to in moved}
    stated.update(str(part.rw.original["id"]) for part in stances)
    await _ops.rename_stated_refs(runner, ns, stated, {rec.survivor_id: absorbed_id}, rec.id, True)
    for tid, found in left_behind:
        await _ops._delete_moved_trace(runner, ns, tid, found)
    gone = [e for e in gone if e is not None]
    judged = await _ops.retired_by(runner, ns, gone, {e["props"]["id"] for e in gone})
    judged += [
        e
        for e in await _ops.retired_by(runner, ns, undone, {e["props"]["id"] for e in undone})
        if e["props"].get("invalidated_known_at") == to_iso(rec.created_at)
    ]
    judged += [edge for rid in superseded if (edge := await runner.get_current_edge(ns, rid)) is not None]
    touched = [*gone, *undone, *(part.back[-1] for part in parts)]
    judged += await _ops.retired_since(runner, ns, touched, caps, rec.created_at)
    judged = list({e["props"]["id"]: e for e in judged}.values())
    await _ops.resettle_endpoints(runner, ns, gone, caps, at, in_place=True, back=judged)
    for rid, rows in restate.items():
        await _state_again(runner, ns, rec.id, rid, rows, rec.created_at, contradiction, caps)
    recounted = _ops._dedup_list([absorbed_id, rec.survivor_id, *restored.values(), *restored])
    entity.source_count = (await _ops.recount_sources(runner, ns, recounted))[absorbed_id]
    if moved:
        await _forward_siblings(runner, ns, rec.id, moved, deleted, handed, live=live_merges, entries=live_entries)
    newest = [
        await _ops.list_relation_versions(runner, ns, rid, newest_first=True) for rid in {r.id: 0 for r in relations}
    ]
    relations = [versions[0] for versions in newest if versions]
    survivor = None
    if await exists(rec.survivor_id):
        given, dropped, respelled = await _undo_aliases(runner, ns, rec)
        survivor = await _ops.update_entity(
            runner,
            ns,
            rec.survivor_id,
            aliases=given,
            remove_aliases=dropped,
            remove_properties=list(rec.added_properties),
            remove_external_ids=rec.added_external_ids,
        )
        await runner.upsert_nodes(ns, L_MERGE, respelled)
    pair = [absorbed_id, rec.survivor_id]
    for eid, left in (await _ops.drop_withdrawn_aliases(runner, ns, pair, at, undone=rec.id)).items():
        for shown in (entity, survivor):
            if shown is not None and shown.id == eid:
                shown.aliases = left.aliases
    reverted = rec.model_copy(update={"reverted_at": at})
    await _write_merges(runner, ns, [reverted], {rec.id: entries})
    await _ops.forget_merge_marks(runner, ns, rec.survivor_id, rec.id)
    if restate or any(part.stay or part.carried for part in planned):
        await runner.upsert_nodes(ns, L_MERGE, [(rec.id, {**_encode_merge(ns, reverted), "undo_json": None})])
    if held is None:
        entity.outcome = "created"
    _ops.stamp_outcomes([entity, survivor, *relations, *preferences, *decisions], at)
    return UnmergeResult(
        merge=_without_hand(reverted),
        entity=entity,
        survivor=survivor,
        relations=relations,
        preferences=preferences,
        decisions=decisions,
    )
