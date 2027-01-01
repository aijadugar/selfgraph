from __future__ import annotations

import asyncio
import heapq
import json
import logging
import math
import re
import sys
import unicodedata
from array import array
from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable, Collection, Iterable, Mapping, Sequence
from contextvars import ContextVar
from datetime import timezone
from functools import partial, wraps
from itertools import islice
from typing import TYPE_CHECKING, Any, Literal, NamedTuple, Protocol, TypeVar, cast

from . import _ops, _seedscan
from ._context import ContextFormat, ContextRenderer, fit_context, prompt_line
from ._maintenance import scan_entities, scan_relations
from ._marks import MARK_CLASS
from ._ops import AsOf, _paged
from ._serde import (
    L_CHUNK,
    L_ENTITY,
    L_EVIDENCE,
    L_PROFILE,
    L_SOURCE,
    L_SOURCE_VERSION,
    L_TRACE,
    R_HAS_CHUNK,
    _loads,
    _stored_json,
    decode_entity,
    from_iso,
    preference_edge_type,
)
from ._unicode import DECIMAL_CLASS, LETTER_CLASS, WORD_CLASS, LazyPattern, lower
from .errors import StoreError, ValidationError
from .extraction.chunking import context_tokens
from .ids import _FORMAT, _TRADE_MARKS, _fold_name, _word_runs, content_hash, embedding_key, normalize_text, profile_id
from .models import (
    AmbiguousEntity,
    AnswerabilityReport,
    ContextData,
    ContextEvidence,
    ContextLabel,
    ContextRecord,
    DecisionTrace,
    Entity,
    ImpactedEntity,
    ImpactResult,
    MatchedValue,
    MissingInformation,
    Neighbor,
    NeighborsResult,
    PathResult,
    PathStep,
    Preference,
    Relation,
    RelationConflict,
    RetrievalResult,
    RetrievalSeed,
    ScoreParts,
    SearchHit,
    SearchLink,
    SearchPassage,
    SearchResult,
    Subgraph,
    TermAmbiguity,
    TermCoverage,
)
from .schema import canonical_entity_type, contradiction_caps, entity_type_spellings, relation_type_forms
from .terms import (
    definition_index,
    expand_tokens,
    grounded_terms,
    relation_phrases,
    schema_forms,
    spells,
    stem,
    stem_parts,
)

_log = logging.getLogger(__name__)
_Found = TypeVar("_Found")

if TYPE_CHECKING:
    from .client import SelfGraph
    from .schema import Schema

__all__ = ["answerability", "check_answerable", "find_path", "mark_partial", "neighbors", "retrieve", "search"]

_PARTIAL: ContextVar[list[bool] | None] = ContextVar("selfgraph_partial", default=None)

_STOPWORDS = frozenset(
    {
        "a",
        "an",
        "and",
        "are",
        "as",
        "at",
        "be",
        "by",
        "did",
        "do",
        "does",
        "for",
        "from",
        "had",
        "has",
        "have",
        "how",
        "in",
        "is",
        "it",
        "its",
        "of",
        "on",
        "or",
        "that",
        "the",
        "their",
        "them",
        "they",
        "to",
        "was",
        "were",
        "what",
        "when",
        "which",
        "who",
        "why",
        "will",
        "with",
    }
)

_FILLER = frozenset(
    {
        "about",
        "all",
        "any",
        "can",
        "could",
        "describe",
        "does",
        "explain",
        "find",
        "give",
        "i",
        "know",
        "list",
        "many",
        "me",
        "much",
        "my",
        "our",
        "please",
        "should",
        "show",
        "tell",
        "there",
        "we",
        "where",
        "whom",
        "whose",
        "would",
        "you",
        "your",
    }
)
_FUNCTION = (
    frozenset({"also", "am", "been", "being", "both", "but", "each", "he", "her", "here", "him", "his", "if"})
    | frozenset({"may", "might", "must", "no", "nor", "not", "only", "she", "so", "than", "then", "these", "this"})
    | frozenset({"those", "too", "us", "very", "yes", "yet"})
)
_FOREIGN_WORDS = (
    frozenset({"le", "la", "les", "un", "une", "des", "du", "de", "au", "aux", "et", "ou", "en", "dans", "sur"})
    | frozenset({"est", "sont", "été", "être", "ce", "cet", "cette", "ces", "qui", "que", "ne", "pas", "se", "sa"})
    | frozenset({"ses", "leur", "leurs", "il", "elle", "ils", "elles", "nous", "vous", "je", "y", "avec", "sans"})
    | frozenset({"sous", "entre", "aussi", "mais", "donc", "dont", "où", "lui", "ont", "el", "los", "las", "una"})
    | frozenset({"unos", "unas", "del", "al", "es", "fue", "ser", "su", "sus", "lo", "por", "para", "como", "más"})
    | frozenset({"pero", "este", "esta", "estos", "estas", "gli", "di", "della", "dei", "degli", "delle", "dello"})
    | frozenset({"alla", "agli", "alle", "nel", "nella", "nei", "negli", "ed", "è", "sono", "che", "da", "dal"})
    | frozenset({"dalla", "sul", "sulla", "tra", "fra", "non", "anche", "più", "os", "um", "uma", "umas", "do"})
    | frozenset({"dos", "das", "na", "nas", "em", "ao", "aos", "é", "são", "foi", "seu", "sua", "com", "não", "pelo"})
    | frozenset({"pela", "der", "dem", "ein", "eine", "einer", "eines", "und", "oder", "ist", "sind", "wird"})
    | frozenset({"werden", "wurde", "zu", "zum", "zur", "im", "vom", "bei", "aus", "von", "sich", "nicht", "auch"})
    | frozenset({"auf", "nach", "wie", "dass", "sie", "à", "par", "pour", "notre", "nos", "votre", "vos", "per"})
    | frozenset({"für", "mit", "einen", "einem", "durch", "über", "unter", "aber", "er", "wir", "ihr", "ihre", "vor"})
    | frozenset({"bis"})
)
_ASKING = (
    frozenset({"ever", "else", "still", "now", "before", "wer", "wen", "wem", "wessen", "wo", "wohin", "woher"})
    | frozenset({"wann", "warum", "welche", "welcher", "welches", "welchen", "quoi", "quand", "comment", "pourquoi"})
    | frozenset({"quel", "quelle", "quels", "quelles", "combien", "quién", "quiénes", "dónde", "qué", "cuándo"})
    | frozenset({"cómo", "cuál", "cuáles", "cuánto", "chi", "dove", "cosa", "quale", "quali", "perché", "quanto"})
    | frozenset({"quem", "onde", "qual", "quais"})
)
_IRREGULAR = LazyPattern(rf"(?<![{WORD_CLASS}])(?:won|can)['’ʼ]t(?![{WORD_CLASS}])")
_CLITIC = LazyPattern(
    rf"n(?<=[{WORD_CLASS}]n)['’ʼ]t(?![{WORD_CLASS}])|['’ʼ](?<=[{WORD_CLASS}]['’ʼ])(?:s|ll|re|ve|d|m)(?![{WORD_CLASS}])"
)
_DASHES = str.maketrans(dict.fromkeys(map(chr, (*range(0x2010, 0x2016), 0x2212)), "-"))
_DIGIT = LazyPattern(f"[{DECIMAL_CLASS}]")
_DIGIT_GROUP = LazyPattern(rf"(?<![{DECIMAL_CLASS}])[{DECIMAL_CLASS}]+(?:[-/:][{DECIMAL_CLASS}]+)+")
_ACCENT = re.compile("([a-z\u00df-\u024f\u1e00-\u1eff])[\u0300-\u036f]+")
_CJK = (
    "\u1100-\u11ff\u3005\u3007\u3021-\u3029\u3038-\u303b\u3041-\u30ff\u3131-\u318e\u31f0-\u31ff"
    "\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7a3\uf900-\ufaff\uff66-\uff9f\U00020000-\U000323af"
)
_SEA = (
    "\u0e01-\u0e4e\u0e81-\u0ece\u0edc-\u0edf\u1000-\u103f\u1050-\u108f\u109a-\u109d\u1780-\u17d3\u17d7"
    "\u17dc-\u17dd\ua9e0-\ua9ef\ua9fa-\ua9fe\uaa60-\uaa7f"
)
_ARTICLE = LazyPattern(
    "(?:[\u0648\u0641]?[\u0628\u0643]?\u0627\u0644|[\u0648\u0641]?\u0644\u0644)?([\u0621-\u064a]{2,})"
)
_PAIRED_PART = LazyPattern(f"([{_CJK}{_SEA}]+)|[^{_CJK}{_SEA}]+")
_SEA_CHAR = LazyPattern(f"[{_SEA}]")
_MARK = LazyPattern(f"[{MARK_CLASS}]")
_UNSPACED = LazyPattern(
    "[\u3005\u3007\u3021-\u3029\u3038-\u303b\u3041-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff"
    f"\uff66-\uff9f\U00020000-\U000323af{_SEA}]"
)
_FIGURE = LazyPattern(
    rf"(?:(?<![{WORD_CLASS}{MARK_CLASS}])|(?<={_UNSPACED._source}))"
    rf"[{DECIMAL_CLASS}]+(?:[.,][{DECIMAL_CLASS}]+)+"
    rf"(?:(?![{WORD_CLASS}{MARK_CLASS}])|(?={_UNSPACED._source}))"
)
_CURRENCY = (
    r"$\u00a2-\u00a5\u058f\u060b\u07fe\u07ff\u09f2\u09f3\u09fb\u0af1\u0bf9\u0e3f\u17db\u20a0-\u20c0\ua838\ufdfc"
    r"\ufe69\uff04\uffe0\uffe1\uffe5\uffe6"
)
_NUMBER = LazyPattern(
    rf"(?:(?<![{WORD_CLASS}{MARK_CLASS}])|(?<={_UNSPACED._source}))(?<![{DECIMAL_CLASS}][.,/:])"
    rf"(-?)((?:(?:us\$|usd|eur|gbp|[{_CURRENCY}]) ?)?)"
    rf"([{DECIMAL_CLASS}]+(?:[-/:][{DECIMAL_CLASS}]+)+|[{DECIMAL_CLASS}]+(?:[.,][{DECIMAL_CLASS}]+)*)"
    rf"(?:( ?(?:%|percent|usd|eur|gbp)| ?[{_CURRENCY}])(?:(?![{WORD_CLASS}])|(?={_UNSPACED._source})))?"
)
_WORD_TAIL = LazyPattern(f"[{WORD_CLASS}{MARK_CLASS}]*")
_MARK_FOLDS = {"$": "usd", "us$": "usd", "€": "eur", "£": "gbp", "percent": "%"}
_ASCII_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")
_HIRAGANA = LazyPattern("[\u3041-\u309f]+")
_HAN_RUN = LazyPattern("[\u3005\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U000323af]+")
_UNSPACED_FILLER = frozenset(
    {
        *("哪里", "哪儿", "什么", "什么时候", "为什么", "怎么", "怎样", "怎么样", "多少"),
        *("どこ", "だれ", "なに", "いつ"),
        *("ที่ไหน", "ไหน", "อะไร", "ใคร", "เมื่อไร", "เมื่อไหร่", "อย่างไร", "ยังไง", "ทำไม", "เท่าไร", "เท่าไหร่", "ไหม"),
        *("ครับ", "ค่ะ", "ຢູ່ໃສ", "ໃສ", "ຫຍັງ", "ໃຜ", "ເມື່ອໃດ", "ແນວໃດ", "ເປັນຫຍັງ", "ບໍ"),
        *("នៅណា", "ណា", "អ្វី", "នរណា", "ពេលណា", "យ៉ាងម៉េច", "ហេតុអ្វី", "ប៉ុន្មាន", "ទេ"),
        *("ဘယ်မှာ", "ဘယ်သူ", "ဘယ်တော့", "ဘယ်လို", "ဘာကြောင့်", "ဘယ်လောက်", "ဘယ်", "ဘာ", "သလဲ", "လဲ"),
    }
)
_EDGE_FILLER = "在是的了吗呢哪谁誰"
_LONE_FILLER = frozenset("几何")
_FILLER_LONGEST = max(map(len, _UNSPACED_FILLER))
_YEAR = re.compile("[12][0-9]{3}")
_ORDINAL = re.compile("[0-9]{1,2}(?:st|nd|rd|th)")
_SHORT = re.compile("[0-9]{1,2}")
_DATE_BRIDGE = frozenset({"of", "the"})
_DATE_PARTNERS = {"name": {"ordinal", "number", "year"}, "ordinal": {"name", "year"}, "number": {"name", "ordinal"}}
_DAY_NAME = re.compile(
    "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?"
    "|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|mon(?:day)?|tue(?:s(?:day)?)?"
    "|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?"
)
Bridge = tuple[str, Callable[[Entity, Entity], bool], str, Callable[[Entity, Entity], bool]]
_PAGE = 500
_MAX_POOL = 5000
_SEED_PAGE = 5000
_SEED_DOC_UNITS = 1 << 20
_SEED_ENTRY_UNITS = 256
_SEED_INDEX_MAX = 200_000
_SEED_HISTORY_BYTES = 16 << 20
_SeedDoc = tuple[Entity, str, int, dict[str, int], str, list[dict[str, Any]] | None]
_AnswerIndex = tuple[
    Callable[[list[str], bool], Awaitable[list[Entity]]],
    Callable[[], Awaitable[dict[str, list]]],
    Callable[[list[list[str]]], Awaitable[list[Entity]]],
]
_NEIGHBOR_PARTS = 8
_MAX_PASSAGES = 40
_PASSAGE_POOL = 40
_LINK_KEEP = 3
_MEANING_RRF = 10
_LINK_FROM = 8
_LINK_NAMES = 30
_LINK_SHARED = 60
_LINK_PATHS = 80
_LINK_REPEAT = 0.5
_LINK_STEP = 0.8
_LINK_START = 0.5
_LINK_TURNS = 2
_LINK_SCORE = 0.7
_WHOLE_PERCENT = 30
_CUT_TOKENS = 80
_FILLER_WEIGHT = 0.25
_LINK_WEIGHT = 0.3
_PASSAGE_BUDGET_PERCENT = 60
_BARE_RELATION = "RELATED_TO"
_MAX_DIVERSE = 200
_BM25_K1 = 0.5
_BM25_B = 0.65
_PASSAGE_BM25 = (1.6, 0.8)
_SCORE_DIGITS = 9
_ROUGH_ERROR = 1e-6
_GREP_WEIGHT = 1.0
_GREP_MIN_ASCII = 3
STRATEGIES = ("bfs", "dfs", "ppr")
_POOL_FACTOR = 4
_WEAK_RESTART = 1e-6
_RELATION_SEEDS = 10
_WRITTEN_TYPE = re.compile(r"[A-Za-z0-9_]+")
_RELATION_ASKING = frozenset({"where", "whom", "whose"})
_PPR_DAMPING = 0.5
_PPR_MAX_ITERATIONS = 50
_PPR_TOLERANCE = 1e-6
_EMBED_BATCH = 64
_PASSAGE_CACHE = 40_000
_passage_docs: dict[str, tuple[int, dict[str, int], bytes]] = {}
_SPAN_END = 0xFFFFFFFF
_SECTION_LINE = re.compile(r"\A\[section: .*\]\n")
_SPAN_MARK = "A"
_passage_stems: dict[str, set[str]] = {}


class PassageRow(NamedTuple):
    no: int
    id: str
    version: str
    identity: bytes
    quoted: bytes
    body: bytes
    length: int


class PassageRows(dict[int, PassageRow]):
    corpus: _Corpus | None = None
    others: bool = False


class _Corpus(NamedTuple):
    count: int
    total: int
    repeats: set[int]
    twins: dict[int, list[int]]


PassageIndex = tuple[PassageRows, dict[str, dict[int, tuple[int, int]]]]


class PassageSource(Protocol):
    async def passage_index(self, ns: str, words: list[str]) -> PassageIndex | None: ...

    async def passage_orders(self, chunks: list[int]) -> dict[int, bytes]: ...

    async def passage_holders(self, ns: str, names: list[list[str]], most: int) -> list[set[int]]: ...


class _PassageScan:
    def __init__(self, graph: SelfGraph, ns: str, as_of: AsOf | None, sources: Collection[str] | None) -> None:
        self._graph, self._ns, self._as_of, self._sources = graph, ns, as_of, sources
        self._nos: dict[str, int] = {}
        self._docs: dict[int, tuple[int, dict[str, int], bytes]] = {}
        self._orders: dict[int, bytes] = {}

    async def _read(self) -> AsyncIterator[tuple[str, str, str, str]]:
        """Read every quotable chunk, or those of the wanted sources, a page of versions at a time.

        @return (AsyncIterator[tuple[str, str, str, str]]): each chunk's source version id, section, text, and id.
        """
        async for page in _ops.scan_nodes(self._graph.store, self._ns, L_SOURCE_VERSION):
            kept = [v for v in page if self._sources is None or v["source_id"] in self._sources]
            versions = [v["id"] for v in kept if _quotable(v, self._as_of)]
            for sv, chunks in (await _chunk_texts(self._graph, self._ns, versions)).items():
                for section, text, cid in chunks:
                    yield sv, section, text, cid

    async def passage_index(self, ns: str, words: list[str]) -> PassageIndex:
        """Read the chunks and where some word stems stand in them, as a store's word index does.

        The words of at most _PASSAGE_CACHE chunks are kept for passage_holders, which reads a larger corpus again.

        @param ns (str): the namespace, the one this scan is for.
        @param words (list[str]): the word stems.
        @return (PassageIndex): the chunks and the counts.
        """
        wanted, lone = set(words), _lone_terms(words)
        rows = PassageRows()
        held: dict[str, dict[int, tuple[int, int]]] = {}
        async for sv, section, text, cid in self._read():
            no = self._nos[cid] = len(rows)
            doc = _lone_doc(lone, section, text)
            rows[no] = PassageRow(no, cid, sv, *_passage_digests(section, text), doc[0])
            if len(rows) <= _PASSAGE_CACHE:
                self._docs[no] = doc
            else:
                self._docs.clear()
            if not wanted.isdisjoint(doc[1]):
                for first, (word, n) in enumerate(doc[1].items()):
                    if word in wanted:
                        held.setdefault(word, {})[no] = first, n
                self._orders[no] = doc[2]
        return rows, held

    async def passage_orders(self, chunks: list[int]) -> dict[int, bytes]:
        """Give the stem order of some chunks that hold a word passage_index asked for.

        @param chunks (list[int]): the chunk numbers, from passage_index.
        @return (dict[int, bytes]): each chunk's stem ids in text order.
        """
        return {no: self._orders[no] for no in chunks}

    async def passage_holders(self, ns: str, names: list[list[str]], most: int) -> list[set[int]]:
        """Find the chunks passage_index read that hold every word of a name.

        @param ns (str): the namespace, the one this scan is for.
        @param names (list[list[str]]): each name's word stems, at least one.
        @param most (int): the chunks past which a name's count no longer matters.
        @return (list[set[int]]): the chunk numbers per name.
        """
        wanted = {word for name in names for word in name}
        holding: dict[str, set[int]] = {word: set() for word in wanted}
        if self._docs or not self._nos:
            for no, (_, counts, _) in self._docs.items():
                for word in wanted & counts.keys():
                    holding[word].add(no)
        else:
            async for _, section, text, cid in self._read():
                if cid in self._nos:
                    for word in wanted & _passage_doc(section, text)[1].keys():
                        holding[word].add(self._nos[cid])
        return [set.intersection(*(holding[word] for word in name)) for name in names]


_RRF_K = 60
_PHRASE_BREAK = re.compile(r"[.!?;](?=[ \t\r\n]|$)|[\n\u3002\uff01\uff1f\uff1b]")
_SENTENCE_BREAK = re.compile(
    r"[.!?;](?=[ \t\r\n]|$)|[\u3002\uff01\uff1f\uff1b]|(?<![^\n]{40})\n|\n(?![ \t]*(?:[a-z(]|`(?!``)))"
)
_CASE_BREAK = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|(?<=[A-Za-z])(?=[0-9])|(?<=[0-9])(?=[a-z])")
KINDS = ("entity", "passage")
HUB_DEGREE = 50
_MAX_MATCHES = 10
_VALUE_POOL = 200
_MAX_VALUE_CHARS = 200
_DECISION_TERMS = frozenset({"decide", "decided", "decision"})
_TYPE_PLURALS = {"people": "person"}
DIRECTIONS = ("out", "in", "both")
MAX_DEPTH = 4
MAX_TERMS = 1000
MAX_TERM_CHARS = 500


def mark_partial() -> None:
    """Record that a store cut an edge read short, so the retrieve, neighbors, impact, or find_path running it says so.

    @return (None): nothing.
    """
    flags = _PARTIAL.get()
    if flags is not None:
        flags.append(True)


def _flags_partial(fn):
    """Set truncated on a read's result when a store marked one of its reads partial.

    @param fn (Callable): the read, returning a result with a truncated field.
    @return (Callable): the wrapped read.
    """

    @wraps(fn)
    async def read(*args, **kwargs):
        """Run the read with a fresh partial flag."""
        flags: list[bool] = []
        token = _PARTIAL.set(flags)
        try:
            result = await fn(*args, **kwargs)
        finally:
            _PARTIAL.reset(token)
        if flags:
            result.truncated = True
        return result

    return read


def _fold(text: str) -> str:
    """Fold text as entity ids fold names, without trademark marks, so query and stored text compare in one form.

    @param text (str): the text to fold.
    @return (str): the NFKC-normalized, casefolded text.
    """
    return _fold_name(_TRADE_MARKS.sub("", text))


def _plain(text: str) -> str:
    """Fold text like _fold and drop the accents U+0300 to U+036F on Latin letters, so cafe and café compare equal.

    @param text (str): the text to fold.
    @return (str): the folded text without accents on its Latin letters.
    """
    return normalize_text(_ACCENT.sub(r"\1", unicodedata.normalize("NFD", _fold(text))))


_SOFT = frozenset(map(_plain, _FUNCTION | _FOREIGN_WORDS | _ASKING))


def _runs(folded: str) -> list[str]:
    """Split folded text into its letter and digit runs in order, dropping stopwords and endings other than n't.

    @param folded (str): the folded text.
    @return (list[str]): the content runs, repeats kept.
    """
    return [
        t
        for t in _word_runs(_CLITIC.sub(lambda m: m[0] if m[0].startswith("n") else "", folded))
        if t not in _STOPWORDS
    ]


def _plain_runs(folded: str) -> list[str]:
    """Split folded text into content runs like _runs, then drop their accents, so a stopword is judged as written.

    @param folded (str): the folded text.
    @return (list[str]): the accent-free content runs, repeats kept.
    """
    return [t if t.isascii() else _plain(t) for t in _runs(folded)]


def _figure_runs(text: str) -> list[str]:
    """Split text into its letter and digit runs like _word_runs, but keep a number with . or , between digits whole.

    @param text (str): the text to split.
    @return (list[str]): the runs, in order.
    """
    runs: list[str] = []
    last = 0
    for m in _FIGURE.finditer(text):
        runs += _word_runs(text[last : m.start()])
        runs.append(m[0])
        last = m.end()
    return runs + _word_runs(text[last:])


def _figures(text: str) -> frozenset[str]:
    """The numbers of a text that have . or , between digits, each as written.

    @param text (str): the text to read.
    @return (frozenset[str]): the distinct numbers.
    """
    return frozenset(_FIGURE.findall(text))


def _grams(run: str) -> list[str]:
    """Split a run so each stretch of CJK, Thai, Lao, Khmer, or Burmese becomes its overlapping character pairs.

    @param run (str): one content run.
    @return (list[str]): the run's tokens, in order, a lone character of those scripts kept whole.
    """
    if run.isascii():
        return [run]
    out: list[str] = []
    for m in _PAIRED_PART.finditer(run):
        part = m[0]
        out.extend([part] if m[1] is None or len(part) == 1 else [part[i : i + 2] for i in range(len(part) - 1)])
    return out


def _token_list(text: str) -> list[str]:
    """Split text into accent-free casefolded letter and digit tokens in order, unspaced scripts as pairs, no stopwords.

    @param text (str): the text to tokenize.
    @return (list[str]): the content tokens, repeats kept.
    """
    return [g for run in _plain_runs(_fold(text)) for g in _grams(run)]


def _tokens(text: str) -> set[str]:
    """Split text into search tokens like _token_list.

    @param text (str): the text to tokenize.
    @return (set[str]): the distinct content tokens.
    """
    return set(_token_list(text))


def _search_tokens(text: str) -> set[str]:
    """Split a query into search tokens like _tokens, adding each Arabic word both with and without the article.

    @param text (str): the query.
    @return (set[str]): the distinct content tokens, and for each Arabic word its bare form and its form with the
        article al, which is also taken off after the prefix wa, fa, bi, or ka, and from lil.
    """
    found = _tokens(text)
    words = [w for w in map(bare_arabic, found) if w is not None]
    return found.union(words, ("\u0627\u0644" + w for w in words))


def bare_arabic(token: str) -> str | None:
    """Take the article, and a prefix before it, off an Arabic word.

    @param token (str): a search token.
    @return (str | None): the bare word, the token itself when it has no article, or None when it is not Arabic.
    """
    match = _ARTICLE.fullmatch(token)
    return match[1] if match else None


def _name_tokens(text: str) -> set[str]:
    """Split text into casefolded letter and digit runs, keeping accents and CJK runs whole, for name similarity.

    @param text (str): the text to tokenize.
    @return (set[str]): the distinct content runs.
    """
    return set(_runs(_fold(text)))


def _stems(tokens: Iterable[str]) -> set[str]:
    """Reduce tokens to their singular stems, so a plural word and its singular compare equal.

    @param tokens (Iterable[str]): casefolded content tokens.
    @return (set[str]): the distinct stems.
    """
    return {stem(t) for t in tokens}


def _named(rel_type: str, terms: frozenset[str]) -> bool:
    """Whether the query names a relation type, as use names USES.

    @param rel_type (str): the relation type.
    @param terms (frozenset[str]): the query's stems.
    @return (bool): True when a stem of the type is among the terms.
    """
    return not terms.isdisjoint(_stems(_tokens(rel_type)))


def _short_tokens(text: str) -> set[str]:
    """The single-character tokens of a text, stopwords included, or a text of symbols only, for exact name matches.

    @param text (str): the text to tokenize.
    @return (set[str]): the distinct casefolded one-character tokens, or the whole stripped text when it has no letter
        or digit, such as an emoji name.
    """
    folded = _plain(text)
    runs = _word_runs(_CLITIC.sub("", folded))
    return {t for t in runs if len(t) == 1} if runs else {folded.strip()} - {""}


def _accented_runs(text: str) -> set[str]:
    """The content runs of a text that carry accents, as written but casefolded, for stores that match names as stored.

    @param text (str): the text to tokenize.
    @return (set[str]): the distinct runs whose accent-free form differs.
    """
    return {t for t in _runs(_fold(text)) if _plain(t) != t}


def _code_words(text: str) -> str:
    """Append the parts of each camelCase or PascalCase word, so chargeCard also matches charge card.

    @param text (str): the text to read.
    @return (str): the text, then the parts of every word with an inner case change.
    """
    return " ".join([text, *(_CASE_BREAK.sub(" ", w) for w in _word_runs(text) if _CASE_BREAK.search(w))])


def _entity_text(e: Entity) -> str:
    """Build the searchable text of an entity from its name, type, aliases, and string properties.

    @param e (Entity): the entity to describe.
    @return (str): the concatenated searchable text.
    """
    parts = [e.name, e.type, *e.aliases]
    parts.extend(str(v) for _, v in sorted(e.properties.items()) if isinstance(v, str))
    return " ".join(parts)


def _entity_doc(e: Entity) -> tuple[str, list[str]]:
    """Fold an entity's searchable text once and split it as _token_list does, for the corpus statistics and the score.

    @param e (Entity): the entity to describe.
    @return (tuple[str, list[str]]): the folded searchable text and its content tokens, repeats kept.
    """
    text = _entity_text(e)
    return _plain(text), _token_list(text)


def _seed_matched(entity: Entity, tokens: set[str], exact: set[str]) -> list[str]:
    """List the query tokens a seed holds.

    @param entity (Entity): the seed.
    @param tokens (set[str]): the query tokens the seeds were matched on.
    @param exact (set[str]): short query tokens that seed an entity whose whole name equals one.
    @return (list[str]): the tokens, sorted.
    """
    folded, doc = _entity_doc(entity)
    return sorted({*_matched(tokens, folded, _stems(doc)), *({_plain(entity.name)} & exact)})


def _holds_word(entity: Entity, tokens: set[str], exact: set[str]) -> bool:
    """Whether a seed holds a query token other than as a number standing alone in a property.

    @param entity (Entity): the seed.
    @param tokens (set[str]): the query tokens the seeds were matched on.
    @param exact (set[str]): short query tokens that seed an entity whose whole name equals one.
    @return (bool): True when it does.
    """
    words = _token_list(" ".join([entity.name, entity.type, *entity.aliases]))
    words += [
        t
        for _, v in sorted(entity.properties.items())
        if isinstance(v, str)
        for t in _token_list(v)
        if not (t.isascii() and t.isdigit())
    ]
    return _plain(entity.name) in exact or bool(_matched(tokens, " ".join(words), _stems(words)))


def _keep_seed_candidates(
    entities: Iterable[Entity],
    docs: list[tuple[str, list[str]]] | None,
    query_tokens: set[str],
    exact: set[str] | frozenset[str],
    kept: tuple[list[tuple[Entity, tuple[str, list[str]]]], int] | None,
    query_stems: set[str] | None = None,
) -> tuple[list[tuple[Entity, tuple[str, list[str]]]], int] | None:
    """Retain positive-score candidates within the document and full-record budget.

    @param entities (Iterable[Entity]): the entity page.
    @param docs (list | None): its folded documents, when retained by the corpus pass.
    @param query_tokens (set[str]): query tokens.
    @param exact (set[str] | frozenset[str]): exact-name query tokens.
    @param kept (tuple | None): candidates and units used, or None after overflow.
    @param query_stems (set[str] | None): shared query stems, or None to compute for this page.
    @return (tuple | None): bounded candidates and units, or None after overflow.
    """
    if kept is None:
        return None
    if query_stems is None:
        query_stems = _stems(query_tokens)
    candidates, units = kept
    for index, entity in enumerate(entities):
        doc = docs[index] if docs is not None else _entity_doc(entity)
        if (
            query_stems.isdisjoint(_stems(doc[1]))
            and _grep_score(query_tokens, doc[0]) == 0
            and (not exact or _plain(entity.name) not in exact)
        ):
            continue
        units += len(doc[0]) + 16 * len(doc[1]) + _SEED_ENTRY_UNITS + (len(entity.model_dump_json()) + 7) // 8
        if units > _SEED_DOC_UNITS:
            return None
        candidates.append((entity, doc))
    return candidates, units


def _seed_corpus(
    entities: Iterable[Entity],
    query_tokens: set[str],
    stats: tuple[int, int, dict[str, int]] | None = None,
    *,
    retain: bool = True,
) -> tuple[tuple[int, int, dict[str, int]], list[tuple[str, list[str]]] | None]:
    """Collect corpus statistics while retaining documents within the call's text and token budget.

    @param entities (Iterable[Entity]): the page to tokenize.
    @param query_tokens (set[str]): query tokens for the corpus statistics.
    @param stats (tuple | None): previous pages' statistics.
    @param retain (bool): whether this page can be reused for scoring.
    @return (tuple): corpus statistics and retained documents, or None when the budget is exceeded.
    """
    docs: list[tuple[str, list[str]]] | None = [] if retain else None
    units = 0

    def tokenized():
        nonlocal docs, units
        for entity in entities:
            folded, tokens = _entity_doc(entity)
            if docs is not None:
                units += len(folded) + 16 * len(tokens) + 32
                if units > _SEED_DOC_UNITS:
                    docs = None
                else:
                    docs.append((folded, tokens))
            yield tokens

    return _corpus_stats(query_tokens, tokenized(), stats), docs


def _clip(value: object) -> str:
    """Render a property value for a context line, cut to _MAX_VALUE_CHARS characters and marked "..." when longer.

    @param value (object): the property value.
    @return (str): the rendered value.
    """
    text = str(value)
    return f"{text[:_MAX_VALUE_CHARS]}..." if len(text) > _MAX_VALUE_CHARS else text


def _format_props(props: dict) -> str:
    """Render entity or relation properties as a compact brace-wrapped string, each long value cut by _clip.

    @param props (dict): the properties to render.
    @return (str): the rendered string, or empty when there are none.
    """
    if not props:
        return ""
    return (
        "{"
        + ", ".join(
            f"{k}={_clip(v)}"
            for k, v in sorted(_ops._canon_props(cast(dict, _ops._whole_floats_as_ints(props))).items())
        )
        + "}"
    )


def _entity_line(entity: Entity, typed: bool = True) -> str:
    """Render an entity context line with its type, aliases, and properties.

    @param entity (Entity): the entity to render.
    @param typed (bool): show the type after the name.
    @return (str): the line, as in "Ann [Person] (aka Annie) {title=CTO}".
    """
    line = f"{entity.name} [{entity.type}]" if typed else entity.name
    if entity.aliases:
        line += f" (aka {', '.join(entity.aliases)})"
    props = _format_props(entity.properties)
    return f"{line} {props}" if props else line


def _term_counts(query: set[str], doc: list[str]) -> dict[str, int]:
    """Count each query stem's occurrences among a document's stemmed tokens, in first-occurrence order.

    @param query (set[str]): the query stems.
    @param doc (list[str]): the document's tokens.
    @return (dict[str, int]): the count of each query stem the document holds.
    """
    tf: dict[str, int] = {}
    for token in map(stem, doc):
        if token in query:
            tf[token] = tf.get(token, 0) + 1
    return tf


def _corpus_stats(
    query: set[str], docs: Iterable[list[str]], stats: tuple[int, int, dict[str, int]] | None = None
) -> tuple[int, int, dict[str, int]]:
    """Accumulate the BM25 corpus statistics of some documents onto earlier ones, so a corpus streams in pages.

    @param query (set[str]): the query content tokens.
    @param docs (Iterable[list[str]]): the token list for each document.
    @param stats (tuple[int, int, dict[str, int]] | None): the statistics so far, or None to start.
    @return (tuple[int, int, dict[str, int]]): the document count, total length, and each query stem's document
        frequency.
    """
    terms = _stems(query)
    return _count_stats(terms, ((len(doc), _term_counts(terms, doc)) for doc in docs), stats)


def _count_stats(
    terms: set[str],
    docs: Iterable[tuple[int, dict[str, int]] | tuple[int, dict[str, int], bytes]],
    stats: tuple[int, int, dict[str, int]] | None = None,
) -> tuple[int, int, dict[str, int]]:
    """Accumulate corpus statistics like _corpus_stats from documents already counted by stem.

    @param terms (set[str]): the query stems.
    @param docs (Iterable[tuple]): each document's token count and stem counts, then anything else it carries.
    @param stats (tuple[int, int, dict[str, int]] | None): the statistics so far, or None to start.
    @return (tuple[int, int, dict[str, int]]): the document count, total length, and each query stem's document
        frequency.
    """
    n, total, df = stats or (0, 0, dict.fromkeys(terms, 0))
    for length, counts, *_ in docs:
        n += 1
        total += length
        for token in terms:
            if token in counts:
                df[token] += 1
    return n, total, df


def _score_log(value: float) -> float:
    """Compute matching logs. @param value (float): a weight >= 1. @return (float): the natural logarithm."""
    exponent = 0
    while value >= 2:
        value /= 2
        exponent += 1
    ratio = (value - 1) / (value + 1)
    term, total = ratio, 0.0
    for denominator in range(1, 40, 2):
        total += term / denominator
        term *= ratio * ratio
    return exponent * 0.6931471805599453 + 2 * total


def _weights(stats: tuple[int, int, dict[str, int]]) -> tuple[dict[str, float], float]:
    """The BM25 weight of each query stem and the average document length, from corpus statistics.

    @param stats (tuple[int, int, dict[str, int]]): the corpus statistics, from _corpus_stats.
    @return (tuple[dict[str, float], float]): each query stem's inverse document frequency, and the average length.
    """
    n, total, df = stats
    return {t: _score_log(1 + (n - d + 0.5) / (d + 0.5)) for t, d in df.items()}, (total / n if n else 0) or 1.0


def _passage_weights(stats: tuple[int, int, dict[str, int]]) -> tuple[dict[str, float], float]:
    """The weights of _weights with a question's filler words, such as i, my, or find, counted for less.

    @param stats (tuple[int, int, dict[str, int]]): the corpus statistics, from _corpus_stats.
    @return (tuple[dict[str, float], float]): each query stem's weight, and the average length.
    """
    idf, avgdl = _weights(stats)
    filler = _stems(_FILLER)
    return {t: w * _FILLER_WEIGHT if t in filler else w for t, w in idf.items()}, avgdl


def _sum(values: Iterable[float]) -> float:
    """Sum in input order. @param values (Iterable[float]): the summands. @return (float): the sequential sum."""
    total = 0.0
    for value in values:
        total += value
    return total


def _bm25(terms: set[str], idf: dict[str, float], doc: list[str], avgdl: float) -> float:
    """Score one document's tokens by Okapi BM25 for the query stems.

    @param terms (set[str]): the query stems.
    @param idf (dict[str, float]): each query stem's weight, from _weights.
    @param doc (list[str]): the document's tokens.
    @param avgdl (float): the corpus's average document length.
    @return (float): the score.
    """
    return _bm25_counts(terms, idf, (len(doc), _term_counts(terms, doc)), avgdl)


def _bm25_counts(
    terms: set[str],
    idf: dict[str, float],
    doc: tuple[int, dict[str, int]],
    avgdl: float,
    constants: tuple[float, float] = (_BM25_K1, _BM25_B),
) -> float:
    """Score one document by Okapi BM25 like _bm25, from its token count and stem counts in first-occurrence order.

    @param terms (set[str]): the query stems.
    @param idf (dict[str, float]): each query stem's weight, from _weights.
    @param doc (tuple[int, dict[str, int]]): the document's token count and stem counts.
    @param avgdl (float): the corpus's average document length.
    @param constants (tuple[float, float]): k1, how much a repeated stem adds, and b, how much a long document loses;
        _PASSAGE_BM25 for passages.
    @return (float): the score.
    """
    length, counts = doc
    k1, b = constants
    norm = k1 * (1 - b + b * length / avgdl)
    score = 0.0
    for t, f in counts.items():
        if t in terms:
            score += idf[t] * f * (k1 + 1) / (f + norm)
    return round(score, _SCORE_DIGITS)


def _stem_pairs(stems: list[str]) -> list[tuple[str, str]]:
    """List the distinct pairs of different stems that stand next to each other, in first-occurrence order.

    @param stems (list[str]): the stems in text order.
    @return (list[tuple[str, str]]): each adjacent pair, first stem first.
    """
    return list(dict.fromkeys((a, b) for a, b in zip(stems, stems[1:], strict=False) if a != b))


def _text_pairs(text: str) -> list[tuple[str, str]]:
    """List the adjacent stem pairs of a text within each sentence or line, camelCase words split where they stand.

    @param text (str): the text to read.
    @return (list[tuple[str, str]]): each adjacent pair of different stems, in first-occurrence order.
    """
    pairs: dict[tuple[str, str], None] = {}
    for span in _PHRASE_BREAK.split(text):
        pairs.update(dict.fromkeys(_stem_pairs([stem(t) for t in _token_list(_CASE_BREAK.sub(" ", span))])))
    return list(pairs)


def _query_pairs(query: str, terms: set[str]) -> list[tuple[str, str]]:
    """List the adjacent query stem pairs that earn a passage the phrase bonus.

    @param query (str): the query.
    @param terms (set[str]): the query stems BM25 weighs; a pair needs both of its stems among them.
    @return (list[tuple[str, str]]): each adjacent pair of different stems, in query order.
    """
    return [(a, b) for a, b in _text_pairs(query) if a in terms and b in terms]


def _follows(seq: bytes, first: int, second: int) -> bool:
    """Tell whether two stem ids stand next to each other, in that order, in a passage's stem id sequence.

    @param seq (bytes): the passage's stem ids as unsigned 32-bit integers, from _passage_doc.
    @param first (int): the id of the first stem.
    @param second (int): the id of the second stem.
    @return (bool): whether the second id directly follows the first one.
    """
    pattern = array("I", (first, second)).tobytes()
    at = seq.find(pattern)
    while at != -1 and at % 4:
        at = seq.find(pattern, at + 1)
    return at != -1


def _passage_score(
    terms: set[str],
    pairs: Sequence[tuple[str, str]],
    idf: dict[str, float],
    doc: tuple[int, dict[str, int], bytes],
    avgdl: float,
) -> tuple[float, float, float]:
    """Score a passage by BM25 plus, for each query stem pair it holds next to each other, the mean weight of the two.

    @param terms (set[str]): the query stems.
    @param pairs (Sequence[tuple[str, str]]): the query's adjacent stem pairs, from _query_pairs.
    @param idf (dict[str, float]): each query stem's weight, from _weights.
    @param doc (tuple[int, dict[str, int], bytes]): the passage's _passage_doc.
    @param avgdl (float): the corpus's average document length.
    @return (tuple[float, float, float]): the score, its BM25 part, and its phrase bonus.
    """
    counts = doc[1]
    score = _bm25_counts(terms, idf, (doc[0], counts), avgdl, _PASSAGE_BM25)
    held: list[float] = []
    ids: dict[str, int] | None = None
    for a, b in pairs:
        if a in counts and b in counts:
            ids = ids or {s: i for i, s in enumerate(counts)}
            if _follows(doc[2], ids[a], ids[b]):
                held.append((idf[a] + idf[b]) / 2)
    bonus = _sum(held) if held else 0.0
    return (round(score + bonus, _SCORE_DIGITS) if held else score), score, bonus


def _passage_doc(section: str, text: str) -> tuple[int, dict[str, int], bytes]:
    """Tokenize a chunk once per process, camelCase split in place, _SPAN_MARK at each sentence or line break.

    @param section (str): the chunk's section, or "".
    @param text (str): the chunk's stripped text.
    @return (tuple[int, dict[str, int], bytes]): the chunk's token count and stem counts in first-occurrence order,
        each camelCase word also counted whole as _code_words gives it, and the stem ids (positions in the counts) in
        text order as unsigned 32-bit integers, _SPAN_END between sentences, lines, and the section and the text.
    """
    key = content_hash(f"{section}\n{text}".encode())
    doc = _passage_docs.get(key)
    if doc is None:
        doc = _count_passage(section, text)
        _remember(_passage_docs, key, doc)
    return doc


def _count_passage(section: str, text: str) -> tuple[int, dict[str, int], bytes]:
    """Tokenize a chunk for _passage_doc.

    @param section (str): the chunk's section, or "".
    @param text (str): the chunk's stripped text.
    @return (tuple[int, dict[str, int], bytes]): the chunk's token count, stem counts, and stem ids.
    """
    identity = f"{section}\n{text}"
    plain = _FORMAT.sub("", identity.replace("\u200b", " "))
    split = _CASE_BREAK.sub(" ", plain)
    marked = f" {_SPAN_MARK} ".join(_PHRASE_BREAK.split(_fold(split)))
    counts: dict[str, int] = {}
    ids: dict[str, int] = {}
    stems: dict[str, str] = {}
    seq = array("I")
    for word in (g for run in _plain_runs(marked) for g in _grams(run)):
        if word == _SPAN_MARK:
            seq.append(_SPAN_END)
            continue
        token = stems.get(word) or stems.setdefault(word, sys.intern(stem(word)))
        counts[token] = counts.get(token, 0) + 1
        seq.append(ids.setdefault(token, len(ids)))
    length = len(seq) - seq.count(_SPAN_END)
    wholes: dict[str, int] = {}
    for whole in (w for w in _word_runs(identity) if _CASE_BREAK.search(w)) if split != plain else ():
        wholes[whole] = wholes.get(whole, 0) + 1
    for whole, times in wholes.items():
        for token in map(stem, _token_list(whole)):
            counts[token] = counts.get(token, 0) + times
            length += times
    return length, counts, seq.tobytes()


def passage_words(section: str, text: str) -> tuple[int, dict[str, int], bytes, tuple[bytes, bytes, bytes]]:
    """Count a chunk's words for a store that keeps them in an index, as passage_index reads them back.

    @param section (str): the chunk's section, or "".
    @param text (str): the chunk's stripped text, not empty.
    @return (tuple[int, dict[str, int], bytes, tuple[bytes, bytes, bytes]]): the token count, stem counts, and stem ids
        of _passage_doc, and the digests of the section with the text, of the passage as quoted, and of the text.
    """
    return *_count_passage(section, text), _passage_digests(section, text)


def _passage_digests(section: str, text: str) -> tuple[bytes, bytes, bytes]:
    """Digest a chunk for PassageRow.

    @param section (str): the chunk's section, or "".
    @param text (str): the chunk's stripped text.
    @return (tuple[bytes, bytes, bytes]): the digests of the section with the text, of the passage as quoted, and of
        the text.
    """
    texts = (f"{section}\n{text}", _quoted(section, text), text)
    digests = [bytes.fromhex(content_hash(t.encode())) for t in texts]
    return digests[0], digests[1], digests[2]


def _remember(cache: dict[str, Any], key: str, value: object) -> None:
    """Keep a value in a passage cache, dropping every eighth entry first when it is full.

    A search reads every passage in the same order, so emptying the cache or dropping the oldest entries would leave
    the next search nothing to reuse.

    @param cache (dict[str, Any]): the cache.
    @param key (str): the entry's key.
    @param value (object): the entry's value.
    @return (None): nothing.
    """
    if len(cache) >= _PASSAGE_CACHE:
        for stale in list(cache)[::8]:
            del cache[stale]
    cache[key] = value


def _seed_scores(
    entities: Iterable[Entity],
    query_tokens: set[str],
    exact: set[str] | frozenset[str],
    stats: tuple[int, int, dict[str, int]],
    docs: list[tuple[str, list[str]]] | None = None,
) -> list[tuple[Entity, float]]:
    """Score entities by Okapi BM25 over the corpus statistics plus a grep boost and an exact-name boost, divided by.

    @param entities (Iterable[Entity]): the entities to score.
    @param query_tokens (set[str]): the content tokens from the query.
    @param exact (set[str] | frozenset[str]): short query tokens that seed an entity whose whole name equals one.
    @param stats (tuple[int, int, dict[str, int]]): the corpus statistics, from _corpus_stats.
    @param docs (list[tuple[str, list[str]]] | None): each entity's _entity_doc, in order, or None to build them.
    @return (list[tuple[Entity, float]]): the entities with a positive score, with it.
    """
    idf, avgdl = _weights(stats)
    terms = _stems(query_tokens)
    scored = []
    for i, entity in enumerate(entities):
        if docs is None:
            text = _entity_text(entity)
            folded, doc = _plain(text), _token_list(text) if query_tokens else []
        else:
            folded, doc = docs[i]
        bm25 = _bm25(terms, idf, doc, avgdl) if terms else 0.0
        score = bm25 + _GREP_WEIGHT * (
            _grep_score(query_tokens, folded) + (bool(exact) and _plain(entity.name) in exact)
        )
        if score > 0:
            scored.append((entity, score / _score_log(math.e + entity.source_count)))
    return scored


_SeedKey = Callable[[tuple[Entity, float]], tuple]


def _search_rank(pair: tuple[Entity, float]) -> tuple[float, str]:
    """Order search candidates by score then id, as for the final hits.

    @param pair (tuple[Entity, float]): an entity and its seed score.
    @return (tuple[float, str]): the sort key.
    """
    return -pair[1], pair[0].id


def _seed_rank(pair: tuple[Entity, float]) -> tuple[float, float, str]:
    """Order seeds best first: higher score, then higher stored relevance, then lower id.

    @param pair (tuple[Entity, float]): an entity and its seed score.
    @return (tuple[float, float, str]): the sort key.
    """
    return -pair[1], -(pair[0].relevance or 0.0), pair[0].id


def _grep_score(terms: set[str], text: str) -> int:
    """Count query terms found as a substring, skipping ASCII terms too short to be specific.

    @param terms (set[str]): the query content tokens.
    @param text (str): the folded searchable text.
    @return (int): the number of terms found as a substring.
    """
    return sum(1 for t in terms if (len(t) >= _GREP_MIN_ASCII or not t.isascii()) and t in text)


def _select_seeds(
    entities: list[Entity], query_tokens: set[str], k: int, exact: set[str] | frozenset[str] = frozenset()
) -> list[tuple[Entity, float]]:
    """Rank entities by BM25 plus a grep boost and an exact-name boost, divided by the log of their source count.

    A tie goes to the higher stored relevance, then the lower id; without relevance the order is unchanged.

    @param entities (list[Entity]): the candidate entities.
    @param query_tokens (set[str]): the content tokens from the query.
    @param k (int): the maximum number of seeds to keep.
    @param exact (set[str] | frozenset[str]): short query tokens that seed an entity whose whole name equals one.
    @return (list[tuple[Entity, float]]): seed entities with their scores, best first.
    """
    stats, docs = _seed_corpus(entities, query_tokens)
    return heapq.nsmallest(k, _seed_scores(entities, query_tokens, exact, stats, docs), key=_seed_rank)


async def _scan_seeds(
    graph: SelfGraph,
    ns: str,
    query_tokens: set[str],
    k: int,
    exact: set[str],
    as_of: AsOf | None,
    valid: list[Preference] | None,
    keep: Callable[[Entity], bool] | None = None,
    accented: set[str] | frozenset[str] = frozenset(),
    favored: Callable[[Entity], bool] | None = None,
    key: _SeedKey = _seed_rank,
) -> list[tuple[Entity, float]]:
    """Rank every entity as a seed, as _select_seeds does, streaming id-ordered pages.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param query_tokens (set[str]): the content tokens from the query.
    @param k (int): the maximum number of seeds to keep.
    @param exact (set[str]): short query tokens that seed an entity whose whole name equals one.
    @param as_of (AsOf | None): score only the entities visible at this time, or None for all.
    @param valid (list[Preference] | None): the preference versions valid at as_of.
    @param keep (Callable[[Entity], bool] | None): score only the entities it accepts, or None for all.
    @param accented (set[str] | frozenset[str]): the query's accented runs as written, also sent to seed_candidates.
    @param favored (Callable[[Entity], bool] | None): keep the entities it accepts before the others, or None.
    @param key (_SeedKey): the ranking to use before applying k.
    @return (list[tuple[Entity, float]]): seed entities with their scores, best first.
    """

    def rank(pair: tuple[Entity, float]) -> tuple:
        return favored is not None and not favored(pair[0]), *key(pair)

    entries = await _seed_index(graph, ns)
    if entries is not None and (as_of is None or not entries or entries[0][5] is not None):
        if as_of is not None:
            entries = await _index_at(graph, ns, entries, as_of, valid or [], keep, query_tokens, exact)
            keep = None
        found = await _live(graph, ns, _index_scores(entries, query_tokens, exact, keep), as_of, k, rank)
        found.sort(key=key)
        return [(e.model_copy(deep=True), s) for e, s in found]
    stats = None
    kept: tuple[list[tuple[Entity, tuple[str, list[str]]]], int] | None = ([], 0)
    first: list[Entity] = []
    first_docs: list[tuple[str, list[str]]] | None = None
    pages_read = 0
    query_stems: set[str] | None = None
    terms = query_tokens | exact | accented
    async for page in _entity_pages(graph, ns, as_of, valid, keep, terms):
        stats, docs = _seed_corpus(page, query_tokens, stats, retain=kept is not None)
        pages_read += 1
        if pages_read == 1:
            first, first_docs = page, docs
        else:
            if pages_read == 2:
                query_stems = _stems(query_tokens)
                kept = _keep_seed_candidates(first, first_docs, query_tokens, exact, kept, query_stems)
                first, first_docs = [], None
            kept = _keep_seed_candidates(page, docs, query_tokens, exact, kept, query_stems)

    async def scored():
        if pages_read == 1:
            yield first, first_docs
        elif kept is None:
            async for page in _entity_pages(graph, ns, as_of, valid, keep, terms):
                yield page, None
        elif kept[0]:
            yield [entity for entity, _ in kept[0]], [doc for _, doc in kept[0]]

    best: list[tuple[Entity, float]] = []
    async for page, docs in scored():
        found = await _live(graph, ns, _seed_scores(page, query_tokens, exact, stats, docs), as_of, k, rank)
        best = heapq.nsmallest(k, [*best, *found], key=rank)
    return sorted(best, key=key)


async def _seed_index(graph: SelfGraph, ns: str) -> list[_SeedDoc] | None:
    """Read every entity's seeding document once, kept on the graph until the namespace's write token changes.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @return (list | None): each entity with its folded text, token count, stem counts in first-occurrence order,
        folded name, and property history, in id order, or None for a store that reads seed candidates, a namespace
        no write token covers, or one over _SEED_INDEX_MAX. Every history is None once the namespace's stored
        histories pass _SEED_HISTORY_BYTES.
    """
    if getattr(graph.store, "seed_candidates", None) is not None:
        return None
    token = await _ops.write_generation(graph.store, ns)
    if token is None:
        return None
    held = graph._seed_index.get(ns)
    if held is not None and held[0] == token:
        return held[1]
    entries: list[_SeedDoc] | None = _seedscan.SeedEntries()
    history_bytes = 0
    async for rows in _ops.scan_nodes(graph.store, ns, L_ENTITY, page=_SEED_PAGE):
        for row in rows:
            stored = row.get("history_json") or ""
            if history_bytes <= _SEED_HISTORY_BYTES:
                history_bytes += len(stored.encode("utf-8", "surrogatepass"))
                if history_bytes > _SEED_HISTORY_BYTES:
                    entries[:] = [(*entry[:5], None) for entry in entries]
            history = _loads(stored, []) if history_bytes <= _SEED_HISTORY_BYTES else None
            entries.append(_seed_doc(decode_entity(row), history))
        if len(entries) > _SEED_INDEX_MAX:
            entries = None
            break
    graph._seed_index[ns] = (token, entries)
    return entries


def _seed_doc(entity: Entity, history: list[dict[str, Any]] | None) -> _SeedDoc:
    """Build an entity's seeding document for the seed index.

    @param entity (Entity): the entity.
    @param history (list[dict[str, Any]] | None): its decoded property history, for reads at an earlier time, or None
        when the index does not keep it.
    @return (_SeedDoc): the entity, its folded text, token count, stem counts, folded name, and history.
    """
    folded, tokens = _entity_doc(entity)
    counts: dict[str, int] = {}
    for word in map(stem, tokens):
        counts[word] = counts.get(word, 0) + 1
    return entity, folded, len(tokens), counts, _plain(entity.name), history


async def _index_at(
    graph: SelfGraph,
    ns: str,
    entries: list[_SeedDoc],
    as_of: AsOf,
    valid: list[Preference],
    keep: Callable[[Entity], bool] | None,
    query_tokens: set[str],
    exact: set[str],
) -> list[_SeedDoc]:
    """Give the seeding documents of the entities visible at as_of as they stood then, as _entity_pages reads them.

    Only an entity that can score gets the source count known at as_of.known, since the corpus statistics do not use
    it.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param entries (list[_SeedDoc]): the namespace's seeding documents, from _seed_index.
    @param as_of (AsOf): the valid time, and the time the graph knew it by.
    @param valid (list[Preference]): the preference versions valid at as_of.
    @param keep (Callable[[Entity], bool] | None): keep only the entities it accepts, or None for all.
    @param query_tokens (set[str]): the content tokens from the query.
    @param exact (set[str]): short query tokens that seed an entity whose whole name equals one.
    @return (list[_SeedDoc]): the documents of the visible entities as they stood at as_of, in id order.
    """
    if keep is not None:
        entries = [entry for entry in entries if keep(entry[0])]
    visible = await _visible_at(graph, ns, [entry[0] for entry in entries], as_of, valid)
    out = []
    for entry in entries:
        entity, history = entry[0], entry[5]
        if entity.id not in visible:
            continue
        then = _ops.entity_at(entity, history or [], as_of)
        out.append(entry if then is entity else _seed_doc(then, history))
    if as_of.known is None:
        return out
    terms = _stems(query_tokens)
    hits = [
        i
        for i, (_, folded, _, counts, name, _) in enumerate(out)
        if any(t in counts for t in terms) or (exact and name in exact) or _grep_score(query_tokens, folded)
    ]
    counted = await _ops.with_known_sources(graph.store, ns, [out[i][0] for i in hits], as_of.known)
    for i, entity in zip(hits, counted, strict=True):
        out[i] = (entity, *out[i][1:])
    return out


def _index_scores(
    entries: list[_SeedDoc],
    query_tokens: set[str],
    exact: set[str],
    keep: Callable[[Entity], bool] | None,
) -> list[tuple[Entity, float]]:
    """Score the indexed entities as _seed_scores does over the corpus of those keep accepts.

    @param entries (list): the namespace's seeding documents, from _seed_index.
    @param query_tokens (set[str]): the content tokens from the query.
    @param exact (set[str]): short query tokens that seed an entity whose whole name equals one.
    @param keep (Callable[[Entity], bool] | None): score only the entities it accepts, or None for all.
    @return (list[tuple[Entity, float]]): the entities with a positive score, with it.
    """
    terms = _stems(query_tokens)
    tab = _seedscan.tables(entries)
    if tab is not None:
        return _table_scores(tab, entries, query_tokens, terms, exact, keep)
    n, total, df = 0, 0, dict.fromkeys(terms, 0)
    hits = []
    for entry in entries:
        entity, folded, length, counts, name, _ = entry
        if keep is not None and not keep(entity):
            continue
        n += 1
        total += length
        held = [t for t in terms if t in counts]
        for t in held:
            df[t] += 1
        if held or (exact and name in exact) or _grep_score(query_tokens, folded):
            hits.append(entry)
    idf, avgdl = _weights((n, total, df))
    scored = []
    for entity, folded, length, counts, name, _ in hits:
        tf = {t: f for t, f in counts.items() if t in terms}
        bm25 = _bm25_counts(terms, idf, (length, tf), avgdl) if terms else 0.0
        score = bm25 + _GREP_WEIGHT * (_grep_score(query_tokens, folded) + (bool(exact) and name in exact))
        if score > 0:
            scored.append((entity, score / _score_log(math.e + entity.source_count)))
    return scored


def _table_scores(
    tab: _seedscan.SeedTables,
    entries: list[_SeedDoc],
    query_tokens: set[str],
    terms: set[str],
    exact: set[str],
    keep: Callable[[Entity], bool] | None,
) -> list[tuple[Entity, float]]:
    """_index_scores through the seed index's lookups: the same entities and scores, touching only possible hits.

    An entry holding no query stem has a BM25 part of exactly 0.0, so only the posting lists need BM25; grep and
    exact-name hits come from their own lookups.
    """
    flags, n, total = tab.kept(keep, entries)
    df = dict.fromkeys(terms, 0)
    stem_docs: set[int] = set()
    for t in terms:
        post = tab.postings.get(t, ())
        df[t] = len(post) if flags is None else sum(1 for i in post if flags[i])
        stem_docs.update(post)
    named: set[int] = set()
    for nm in exact or ():
        named.update(tab.names.get(nm, ()))
    grep: dict[int, int] = {}
    for t in query_tokens:
        if len(t) >= _GREP_MIN_ASCII or not t.isascii():
            for i in tab.grep_hits(t):
                grep[i] = grep.get(i, 0) + 1
    idf, avgdl = _weights((n, total, df))
    scored = []
    for i in sorted(stem_docs | named | grep.keys()):
        if flags is not None and not flags[i]:
            continue
        entity, _folded, length, counts, name, _ = entries[i]
        if terms and i in stem_docs:
            tf = {t: f for t, f in counts.items() if t in terms}
            bm25 = _bm25_counts(terms, idf, (length, tf), avgdl)
        else:
            bm25 = 0.0
        score = bm25 + _GREP_WEIGHT * (grep.get(i, 0) + (bool(exact) and name in exact))
        if score > 0:
            d = tab.divisors[i]
            if d is None:
                d = tab.divisors[i] = _score_log(math.e + entity.source_count)
            scored.append((entity, score / d))
    return scored


async def _live(
    graph: SelfGraph,
    ns: str,
    scored: list[tuple[Entity, float]],
    as_of: AsOf | None,
    k: int,
    rank: _SeedKey = _seed_rank,
) -> list[tuple[Entity, float]]:
    """Keep the best k scored entities, judging retirement by removed sources only until k survive, unless at as_of.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param scored (list[tuple[Entity, float]]): entities with their scores.
    @param as_of (AsOf | None): the time of the read, or None for now.
    @param k (int): the maximum number of entities to keep.
    @param rank (_SeedKey): the sort key, lower first.
    @return (list[tuple[Entity, float]]): up to k pairs whose entity is not retired, best first.
    """
    if as_of is not None:
        return heapq.nsmallest(k, scored, key=rank)
    return await _ops.live_ranked(graph.store, ns, sorted(scored, key=rank), k, lambda pair: pair[0].id)


async def _entity_pages(
    graph: SelfGraph, ns: str, as_of: AsOf | None, valid: list[Preference] | None, keep=None, terms=None
):
    """Stream every entity in id-ordered pages, keeping only those visible at as_of, as they stood then, when it is set.

    A store with a seed_candidates(ns, terms) read gives the one page of entities whose names hold a query word.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param as_of (AsOf | None): keep only the entities visible at this time, or None for all.
    @param valid (list[Preference] | None): the preference versions valid at as_of.
    @param keep (Callable[[Entity], bool] | None): keep only the entities it accepts, or None for all.
    @param terms (set[str] | None): the query words, for a store that reads seed candidates by name.
    @return (AsyncIterator[list[Entity]]): the pages.
    """
    seek = getattr(graph.store, "seed_candidates", None)
    if seek is not None:
        pages = _one_page(sorted(map(decode_entity, await seek(ns, sorted(terms or ()))), key=lambda e: e.id))
    else:
        pages = (
            list(map(decode_entity, rows)) async for rows in _ops.scan_nodes(graph.store, ns, L_ENTITY, page=_SEED_PAGE)
        )
    async for page in pages:
        if keep is not None:
            page = [e for e in page if keep(e)]
        if as_of is not None:
            visible = await _visible_at(graph, ns, page, as_of, valid or [])
            page = await _ops.entities_as_of(graph.store, ns, [e for e in page if e.id in visible], as_of)
        yield page


async def _one_page(page: list[Entity]):
    """Yield one page when it holds anything.

    @param page (list[Entity]): the page.
    @return (AsyncIterator[list[Entity]]): the page, or nothing.
    """
    if page:
        yield page


def _cosine(a: Sequence[float], b: Sequence[float]) -> float:
    """The cosine similarity of two vectors, 0 when either has no length.

    @param a (Sequence[float]): one vector.
    @param b (Sequence[float]): the other vector.
    @return (float): the similarity.
    """
    if len(a) != len(b):
        raise ValidationError("embedding vectors must have the same dimensions")
    norm = math.sqrt(_sum(x * x for x in a)) * math.sqrt(_sum(y * y for y in b))
    return _sum(x * y for x, y in zip(a, b, strict=False)) / norm if norm else 0.0


async def _embed(embedder, texts: list[str]) -> list[list[float]]:
    """Embed texts, checking that the embedder returned one vector per text.

    @param embedder (Embedder): the graph's embedder.
    @param texts (list[str]): the texts to embed.
    @return (list[list[float]]): the vectors, in order.
    """
    vectors = await embedder.embed(texts)
    if len(vectors) != len(texts):
        raise ValidationError(f"embedder returned {len(vectors)} vectors for {len(texts)} texts")
    return vectors


async def _embedding_seeds(
    graph: SelfGraph,
    ns: str,
    query: str,
    k: int,
    as_of: AsOf | None,
    valid: list[Preference] | None,
    keep=None,
    rank: _SeedKey = _seed_rank,
) -> list[tuple[Entity, float]]:
    """Rank every entity by the embedder's similarity between its text and the query, best first.

    Reuse stored or cached vectors that match the entity's text, model and query vector width.

    @param graph (SelfGraph): the open graph, with an embedder.
    @param ns (str): the namespace to read.
    @param query (str): the query text.
    @param k (int): the maximum number of seeds to keep.
    @param as_of (AsOf | None): score only the entities visible at this time, or None for all.
    @param valid (list[Preference] | None): the preference versions valid at as_of.
    @param keep (Callable[[Entity], bool] | None): score only the entities it accepts, or None for all.
    @param rank (_SeedKey): the ranking to use before applying k.
    @return (list[tuple[Entity, float]]): the entities with a positive similarity, with it.
    """
    embedder, cache = graph._embedder, graph._embeddings
    (target,) = await embedder.embed([query])
    model = getattr(embedder, "model", None)
    model = model if isinstance(model, str) else None
    best: list[tuple[Entity, float]] = []
    async for page in _entity_pages(
        graph, ns, as_of, valid, keep, _tokens(query) | _short_tokens(query) | _accented_runs(query)
    ):
        texts = {e.id: _entity_text(e) for e in page}
        keys = {eid: embedding_key(model, text) for eid, text in texts.items()}
        found = {
            eid: vector for eid, key in keys.items() if (vector := cache.get((ns, eid), key, len(target))) is not None
        }
        missing = {eid: key for eid, key in keys.items() if eid not in found}
        found.update(await _ops.stored_embeddings(graph.store, ns, missing, len(target)))
        stale = [eid for eid in missing if eid not in found]
        fresh: dict[str, list[float]] = {}
        for start in range(0, len(stale), _EMBED_BATCH):
            chunk = stale[start : start + _EMBED_BATCH]
            vectors = await _embed(embedder, [texts[eid] for eid in chunk])
            fresh.update((eid, list(vector)) for eid, vector in zip(chunk, vectors, strict=True))
        found.update(fresh)
        scored = [(e, _cosine(target, found[e.id])) for e in page]
        await _ops.store_embeddings(graph.store, ns, {eid: (keys[eid], vector) for eid, vector in fresh.items()})
        for eid, key in missing.items():
            cache.put((ns, eid), key, found[eid], evict=eid in fresh)
        live = await _live(graph, ns, [(e, s) for e, s in scored if s > 0], as_of, k, rank)
        best = heapq.nsmallest(k, [*best, *live], key=rank)
    return best


def _fuse(rankings: list[list[tuple[Entity, float]]], k: int, key: _SeedKey = _seed_rank) -> list[tuple[Entity, float]]:
    """Merge seed rankings by reciprocal rank fusion, so an entity high in either list ranks high.

    @param rankings (list[list[tuple[Entity, float]]]): the rankings, each best first.
    @param k (int): the maximum number of seeds to keep.
    @param key (_SeedKey): the ranking to use before applying k.
    @return (list[tuple[Entity, float]]): the fused seeds with their fused scores, best first.
    """
    entities: dict[str, Entity] = {}
    scores: dict[str, float] = {}
    for ranking in rankings:
        for rank, (entity, _) in enumerate(ranking):
            entities[entity.id] = entity
            scores[entity.id] = scores.get(entity.id, 0.0) + 1.0 / (_RRF_K + rank + 1)
    return heapq.nsmallest(k, ((entities[eid], score) for eid, score in scores.items()), key=key)


async def _seed(
    graph: SelfGraph,
    ns: str,
    query: str,
    k: int,
    seeds: str,
    as_of: AsOf | None,
    valid: list[Preference] | None,
    keep: Callable[[Entity], bool] | None = None,
    for_search: bool = False,
    ranked: dict[str, dict[str, float]] | None = None,
    lead: bool = False,
) -> tuple[list[tuple[Entity, float]], str, set[str]]:
    """Rank entities for a query on the seeding ladder: BM25, schema synonyms, then the embedder fused in.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param query (str): the query text.
    @param k (int): the maximum number of entities to keep.
    @param seeds (str): the seeding tier: "bm25", "synonyms", or "embeddings".
    @param as_of (AsOf | None): score only the entities visible at this time, or None for all.
    @param valid (list[Preference] | None): the preference versions valid at as_of.
    @param keep (Callable[[Entity], bool] | None): score only the entities it accepts, or None for all.
    @param for_search (bool): split camelCase words and break score ties by id for search.
    @param ranked (dict[str, dict[str, float]] | None): filled with the lexical score of each entity the BM25 ranking
        kept, under "words", and its embedder similarity, under "embedding", for _seed_parts.
    @param lead (bool): leave out the entities the lexical ranking matched only on a number standing alone in a
        property when it matched another on a word, as retrieve does.
    @return (tuple[list[tuple[Entity, float]], str, set[str]]): the entities with their scores, best first, the tier
        that ran, and the query tokens they were matched on.
    """
    key = _search_rank if for_search else _seed_rank
    tokens, exact, tier = _search_tokens(_code_words(query) if for_search else query), _short_tokens(query), "bm25"
    if seeds != "bm25" and graph.schema is not None:
        tokens, tier = expand_tokens(tokens, graph.schema, _tokens), "synonyms"
    scored = (
        await _scan_seeds(graph, ns, tokens, k, exact, as_of, valid, keep, _accented_runs(query), key=key)
        if tokens or exact
        else []
    )
    if lead and any(t.isascii() and t.isdigit() for t in tokens):

        def holds_word(entity: Entity) -> bool:
            return _holds_word(entity, tokens, exact)

        if len(scored) == k and not all(holds_word(e) for e, _ in scored):
            scored = await _scan_seeds(
                graph, ns, tokens, k, exact, as_of, valid, keep, _accented_runs(query), holds_word, key
            )
        scored = [pair for pair in scored if holds_word(pair[0])] or scored
    if ranked is not None:
        ranked["words"] = {e.id: score for e, score in scored}
    if seeds == "embeddings" and graph._embedder is not None:
        embedded = await _embedding_seeds(graph, ns, query, k, as_of, valid, keep, key)
        if ranked is not None:
            ranked["embedding"] = {e.id: score for e, score in embedded}
        scored = _fuse([scored, embedded], k, key)
        tier = "embeddings"
    return scored, tier, tokens


def _named_seeds(scored: list[tuple[Entity, float]], tokens: set[str], short: set[str]) -> set[str]:
    """Pick the seeds whose whole name or alias the query spells.

    @param scored (list[tuple[Entity, float]]): the entities the query matched, with their scores.
    @param tokens (set[str]): the content tokens from the query.
    @param short (set[str]): the query's one-character tokens, which name an entity whose whole name equals one.
    @return (set[str]): the ids of the named seeds.
    """
    stems = _stems(tokens)
    return {
        e.id
        for e, _ in scored
        if _plain(e.name) in short or any(spells(n, stems, _tokens) for n in (e.name, *e.aliases))
    }


def _seed_parts(
    entity: Entity, ranked: Mapping[str, Mapping[str, float]], tokens: set[str], exact: set[str]
) -> ScoreParts:
    """Split an entity's seed score into its BM25 and substring parts, and add its embedder similarity.

    @param entity (Entity): the seed entity.
    @param ranked (Mapping[str, Mapping[str, float]]): the rankings _seed filled.
    @param tokens (set[str]): the query tokens the entity was matched on.
    @param exact (set[str]): short query tokens that seed an entity whose whole name equals one.
    @return (ScoreParts): the parts; those of a ranking that did not hold the entity are None.
    """
    parts = ScoreParts(embedding=ranked.get("embedding", {}).get(entity.id))
    lexical = ranked.get("words", {}).get(entity.id)
    if lexical is not None:
        named = bool(exact) and _plain(entity.name) in exact
        hits = _grep_score(tokens, _entity_doc(entity)[0]) + named
        boost = _GREP_WEIGHT * hits / _score_log(math.e + entity.source_count)
        parts.words = round(lexical - boost, _SCORE_DIGITS)
        parts.substring = round(boost, _SCORE_DIGITS)
        parts.phrase = 0.0
    return parts


def _type_only_seeds(scored: list[tuple[Entity, float]], found: set[str]) -> set[str]:
    """Pick the seeds matched only on their own type, when another seed holds a query word in its name or content.

    Both are judged by whole words: every query token such a seed holds is a word of its type, and none is a word of its
    name, aliases, or string properties, camelCase split.

    @param scored (list[tuple[Entity, float]]): the entities the query matched, with their scores.
    @param found (set[str]): the query tokens the entities were matched on.
    @return (set[str]): the ids of those seeds, empty when no other seed holds such a word.
    """
    asked, typed, other = _stems(found), set(), False
    for e, _ in scored:
        content = _stems(_token_list(_code_words(_entity_text(e.model_copy(update={"type": ""})))))
        folded, doc = _entity_doc(e)
        if not content.isdisjoint(asked):
            other = True
        elif _stems(_matched(found, folded, _stems(doc))) <= _stems(_token_list(e.type)):
            typed.add(e.id)
    return typed if other else set()


def _weak_seeds(scored: list[tuple[Entity, float]], tier: str, named: set[str], found: set[str]) -> set[str]:
    """Pick the seeds the query does not name that score below the best, when it names another seed, else those
    matched only on their type, when another matches on its name or content (see _type_only_seeds).

    Embedding seeds are matched by meaning rather than by name, so none of them is weak.

    @param scored (list[tuple[Entity, float]]): the entities the query matched, with their scores, best first.
    @param tier (str): the seeding tier that ran.
    @param named (set[str]): the ids of the seeds the query names (see _named_seeds).
    @param found (set[str]): the query tokens the entities were matched on.
    @return (set[str]): the weak seed ids.
    """
    if tier == "embeddings":
        return set()
    if not named:
        return _type_only_seeds(scored, found)
    return {e.id for e, score in scored if score < scored[0][1] and e.id not in named}


async def _traverse(
    graph: SelfGraph,
    ns: str,
    seed_ids: list[str],
    strategy: str,
    depth: int,
    max_nodes: int,
    prefetch: int,
    as_of: AsOf | None = None,
    skip_hubs: bool = False,
    detect_hubs: bool = True,
    terms: frozenset[str] = frozenset(),
    weak: Collection[str] = (),
    follow: frozenset[str] | None = None,
) -> tuple[dict[str, int], list[Relation], set[str], bool]:
    """Walk the current-relation graph out from the seeds in BFS or DFS order over prefetched adjacency.

    A hub is an entity with at least HUB_DEGREE relations. With skip_hubs, a hub reached from a seed is kept but
    not expanded, so the walk never passes through one. An entity's relations whose type the query names are
    followed first, so max_nodes never cuts them for a hub's other relations. The weak seeds are walked after the
    others, into the room max_nodes leaves, and what only they reach is placed past depth.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to traverse.
    @param seed_ids (list[str]): entity ids to start from, best first.
    @param strategy (str): "bfs" or "dfs" traversal order.
    @param depth (int): the maximum number of hops from a seed.
    @param max_nodes (int): the maximum number of entities to collect.
    @param prefetch (int): the most entities whose adjacency to load up front; DFS needs more than it keeps.
    @param as_of (AsOf | None): walk the relations valid at this time instead of the current ones.
    @param skip_hubs (bool): do not expand hubs other than the seeds.
    @param detect_hubs (bool): probe the degree of boundary entities whose adjacency was never loaded.
    @param terms (frozenset[str]): the query's stems.
    @param weak (Collection[str]): the seed ids to walk from after the others.
    @param follow (frozenset[str] | None): the relation types to walk and keep, or None for every type.
    @return (tuple[dict[str, int], list[Relation], set[str], bool]): visited entity ids with distance, the relations
        among them, the visited hubs, and whether max_nodes stopped either pass with more entities to reach.
    """
    if as_of is None and strategy == "bfs":
        return await _walk_current(
            graph, ns, seed_ids, depth, max_nodes, skip_hubs, detect_hubs, terms=terms, weak=weak, follow=follow
        )
    strong = [sid for sid in seed_ids if sid not in weak]
    adjacency = await _prefetch(graph, ns, strong, depth, prefetch, as_of)
    dist: dict[str, int] = {}
    relations: dict[str, Relation] = {}
    cut = False
    for base, starts in ((0, strong), (depth + 1, [sid for sid in seed_ids if sid in weak])):
        start = [(sid, 0) for sid in starts]
        frontier: deque[tuple[str, int]] = deque(start if strategy == "bfs" else list(reversed(start)))
        hops: dict[str, int] = {}
        while frontier and len(dist) < max_nodes:
            node, d = frontier.popleft() if strategy == "bfs" else frontier.pop()
            if hops.get(node, depth + 1) <= d:
                continue
            hops[node] = d
            dist[node] = min(base + d, dist.get(node, base + d))
            if d >= depth:
                continue
            if node not in adjacency:
                upcoming = frontier if strategy == "bfs" else reversed(frontier)
                pending = [n for n, nd in upcoming if nd < depth and n not in adjacency]
                adjacency.update(await _neighbors(graph, ns, list(dict.fromkeys([node, *pending]))[:_PAGE], as_of))
            if skip_hubs and d > 0 and len(adjacency[node]) >= HUB_DEGREE:
                continue
            adjacent = [r for r in adjacency[node] if follow is None or r.type in follow]
            if terms:
                adjacent = sorted(adjacent, key=lambda r: _named(r.type, terms) != (strategy == "bfs"))
            for rel in adjacent:
                relations[rel.id] = rel
                other = rel.to_entity if rel.from_entity == node else rel.from_entity
                if hops.get(other, depth + 1) > d + 1:
                    frontier.append((other, d + 1))
        cut = cut or any(n not in dist for n, _ in frontier)
    missing = [n for n in dist if n not in adjacency]
    for node in dist:
        if node in adjacency:
            relations.update((rel.id, rel) for rel in adjacency[node])
    if missing:
        for rel in await _induced(graph, ns, missing, as_of):
            relations[rel.id] = rel
    hubs = {n for n in dist if n in adjacency and len(adjacency[n]) >= HUB_DEGREE}
    if detect_hubs and missing:
        hubs.update(await _probe_hubs(graph, ns, missing, relations, as_of))
    kept = (r for r in relations.values() if follow is None or r.type in follow)
    return dist, _in_walk_order(_within(kept, dist), dist, terms), hubs, cut


async def _walk_current(
    graph: SelfGraph,
    ns: str,
    seed_ids: list[str],
    depth: int,
    max_nodes: int,
    skip_hubs: bool,
    detect_hubs: bool,
    *,
    terms: frozenset[str],
    weak: Collection[str],
    follow: frozenset[str] | None,
) -> tuple[dict[str, int], list[Relation], set[str], bool]:
    """Walk the current relations breadth-first as _traverse does, reading only what decides which entities it visits.

    Once more entities wait than max_nodes has room for, they are the rest of the walk, so none is expanded any more.
    The relations among the entities it did not expand are then read at once.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to traverse.
    @param seed_ids (list[str]): entity ids to start from, best first.
    @param depth (int): the maximum number of hops from a seed.
    @param max_nodes (int): the maximum number of entities to collect.
    @param skip_hubs (bool): do not expand hubs other than the seeds.
    @param detect_hubs (bool): probe the degree of the visited entities whose relations were not all read.
    @param terms (frozenset[str]): the query's stems.
    @param weak (Collection[str]): the seed ids to walk from after the others.
    @param follow (frozenset[str] | None): the relation types to walk and keep, or None for every type.
    @return (tuple[dict[str, int], list[Relation], set[str], bool]): what _traverse returns.
    """
    adjacency: dict[str, list[Relation]] = {}
    dist: dict[str, int] = {}
    cut = False

    def steps(node: str, found: list[Relation]) -> list[Relation]:
        """Order an entity's relations as the walk follows them.

        @param node (str): the entity id.
        @param found (list[Relation]): its relations, the outgoing ones first.
        @return (list[Relation]): those of the followed types, the ones the query names first.
        """
        kept = [r for r in found if follow is None or r.type in follow]
        return sorted(kept, key=lambda r: not _named(r.type, terms)) if terms else kept

    wave = 1
    for base, starts in (
        (0, [sid for sid in seed_ids if sid not in weak]),
        (depth + 1, [sid for sid in seed_ids if sid in weak]),
    ):
        frontier = deque((sid, 0) for sid in starts)
        waiting = {sid for sid in starts if sid not in dist}
        hops: dict[str, int] = {}
        while frontier and len(dist) < max_nodes:
            node, d = frontier.popleft()
            if hops.get(node, depth + 1) <= d:
                continue
            hops[node] = d
            dist[node] = min(base + d, dist.get(node, base + d))
            waiting.discard(node)
            if d >= depth:
                continue
            if len(dist) + len(waiting) > max_nodes:
                continue
            if node not in adjacency:
                pending = [n for n, nd in frontier if nd < depth and n not in adjacency]
                size = _PAGE if d == 0 else wave
                adjacency.update(await _neighbors(graph, ns, list(dict.fromkeys([node, *pending]))[:size]))
                wave = min(wave * 2, _PAGE)
            if skip_hubs and d > 0 and len(adjacency[node]) >= HUB_DEGREE:
                continue
            for rel in steps(node, adjacency[node]):
                other = rel.to_entity if rel.from_entity == node else rel.from_entity
                if hops.get(other, depth + 1) > d + 1:
                    frontier.append((other, d + 1))
                    if other not in dist:
                        waiting.add(other)
        cut = cut or any(n not in dist for n, _ in frontier)
    hubs = {n for n in dist if n in adjacency and len(adjacency[n]) >= HUB_DEGREE}
    unread = [n for n in dist if n not in adjacency]
    among = {r.id: r for r in _within((r for n in dist for r in adjacency.get(n, ())), dist)}
    if unread:
        among.update((r.id, r) for r in await _induced(graph, ns, unread))
        if detect_hubs:
            hubs.update(await _probe_hubs(graph, ns, unread, among, None))
    kept = [r for r in among.values() if follow is None or r.type in follow]
    return dist, _in_walk_order(kept, dist, terms), hubs, cut


def _in_walk_order(relations: Iterable[Relation], dist: Iterable[str], terms: frozenset[str]) -> list[Relation]:
    """Order relations by the walk alone: entity by entity as visited, whichever way the relations were read.

    An entity lists those of its relations that no earlier one listed: the ones whose type the query names first, then
    the outgoing ones, then by id.

    @param relations (Iterable[Relation]): the relations among the visited entities, each once.
    @param dist (Iterable[str]): the visited entity ids, in the order visited.
    @param terms (frozenset[str]): the query's stems.
    @return (list[Relation]): the relations in that order.
    """
    place = {node: at for at, node in enumerate(dist)}

    def rank(r: Relation) -> tuple[int, bool, bool, str]:
        """Place a relation. @param r (Relation): it. @return (tuple[int, bool, bool, str]): its sort key."""
        first = min(place[r.from_entity], place[r.to_entity])
        return first, not _named(r.type, terms), place[r.from_entity] != first, r.id

    return sorted(relations, key=rank)


def _waves(nodes: list[str], size: int = _NEIGHBOR_PARTS) -> Iterable[list[str]]:
    """Yield consecutive slices of a list, each at most size items long.

    @param nodes (list[str]): the items to slice.
    @param size (int): the most items per slice.
    @return (Iterable[list[str]]): the slices, in order.
    """
    for start in range(0, len(nodes), size):
        yield nodes[start : start + size]


async def _induced(graph: SelfGraph, ns: str, nodes: list[str], as_of: AsOf | None = None) -> list[Relation]:
    """Collect the relations whose endpoints both lie among some entities, pairwise paged reads.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param nodes (list[str]): the entity ids to match on both ends.
    @param as_of (AsOf | None): read the relations valid at this time instead of the current ones.
    @return (list[Relation]): the induced relations, deduplicated by id.
    """
    found: dict[str, Relation] = {}
    chunks = [nodes[i : i + _PAGE] for i in range(0, len(nodes), _PAGE)]
    for src in chunks:
        for dst in chunks:
            if as_of is None:
                fetch = partial(
                    _ops.list_relations,
                    graph.store,
                    ns,
                    from_entity=None,
                    type=None,
                    to_entity=None,
                    from_in=src,
                    to_in=dst,
                )
                rows = await _paged(fetch, page=getattr(graph.store, "page_rows", _PAGE))
            else:
                rows = await _ops.relations_as_of(graph.store, ns, as_of, from_in=src, to_in=dst, count_sources=True)
            for rel in rows:
                found[rel.id] = rel
    return list(found.values())


async def _probe_hubs(
    graph: SelfGraph, ns: str, nodes: list[str], known: Mapping[str, Relation], as_of: AsOf | None
) -> set[str]:
    """Mark depth-boundary entities that are hubs without reading every relation they have.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param nodes (list[str]): the boundary entity ids whose adjacency was never loaded.
    @param known (Mapping[str, Relation]): the relations already collected among the visited entities.
    @param as_of (AsOf | None): count the relations valid at this time instead of the current ones.
    @return (set[str]): the boundary entities with at least HUB_DEGREE incident relations.
    """
    known_deg: dict[str, int] = {}
    for rel in known.values():
        known_deg[rel.from_entity] = known_deg.get(rel.from_entity, 0) + 1
        if rel.to_entity != rel.from_entity:
            known_deg[rel.to_entity] = known_deg.get(rel.to_entity, 0) + 1
    found = {n for n in nodes if known_deg.get(n, 0) >= HUB_DEGREE}
    remaining = [n for n in nodes if n not in found]
    if not remaining:
        return found
    counted = getattr(graph.store, "relation_counts", None)
    if as_of is None and counted is not None:
        counts = await counted(ns, remaining, HUB_DEGREE)
        found.update(n for n in remaining if counts[n] >= HUB_DEGREE)
    elif as_of is None:
        found.update(await _probe_hubs_current(graph, ns, remaining))
    elif as_of.scheduled is None:
        found.update(await _probe_hubs_as_of(graph, ns, remaining, as_of))
    else:
        adjacency = await _neighbors(graph, ns, remaining, as_of)
        found.update(n for n in remaining if len(adjacency[n]) >= HUB_DEGREE)
    return found


async def _probe_hubs_current(graph: SelfGraph, ns: str, nodes: list[str]) -> set[str]:
    """Probe current outgoing adjacency in HUB_DEGREE-bounded reads to tell which nodes are hubs.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param nodes (list[str]): the entity ids to probe.
    @return (set[str]): the nodes with at least HUB_DEGREE incident current relations.
    """
    found: set[str] = set()
    out: dict[str, list[Relation]] = {n: [] for n in nodes}
    for chunk in _waves(nodes, HUB_DEGREE):
        if len(chunk) == 1:
            out[chunk[0]] = await _ops.list_relations(
                graph.store, ns, from_entity=chunk[0], type=None, to_entity=None, skip=0, limit=HUB_DEGREE
            )
            continue
        page = HUB_DEGREE * len(chunk)
        rows = await _ops.list_relations(
            graph.store, ns, from_entity=None, type=None, to_entity=None, skip=0, limit=page, from_in=chunk
        )
        grouped = {n: [rel for rel in rows if rel.from_entity == n] for n in chunk}
        if len(rows) < page:
            out.update(grouped)
            continue
        uncertain = []
        for n in chunk:
            if len(grouped[n]) >= HUB_DEGREE:
                found.add(n)
                out[n] = grouped[n]
            else:
                uncertain.append(n)
        for wave in _waves(uncertain):
            probed = await asyncio.gather(
                *(
                    _ops.list_relations(
                        graph.store, ns, from_entity=n, type=None, to_entity=None, skip=0, limit=HUB_DEGREE
                    )
                    for n in wave
                )
            )
            out.update(zip(wave, probed, strict=False))
    found.update(n for n in nodes if len(out[n]) >= HUB_DEGREE)
    found.update(await _probe_incoming_current(graph, ns, [n for n in nodes if n not in found], out))
    return found


def _incoming_limit(out: list[Relation], node: str) -> int:
    """The most incoming relations to read for a node, counting its self-loops already seen outgoing once.

    @param out (list[Relation]): the node's outgoing relations, complete up to HUB_DEGREE.
    @param node (str): the entity id.
    @return (int): the page limit for its incoming probe, never over HUB_DEGREE.
    """
    loops = sum(1 for r in out if r.to_entity == node)
    return max(1, HUB_DEGREE - len(out) + loops)


async def _probe_incoming_current(
    graph: SelfGraph, ns: str, nodes: list[str], out: Mapping[str, list[Relation]]
) -> set[str]:
    """Probe incoming current relations for the nodes the outgoing probe left under the hub bar.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param nodes (list[str]): the entity ids still under the bar.
    @param out (Mapping[str, list[Relation]]): each node's outgoing relations, complete up to HUB_DEGREE.
    @return (set[str]): the nodes whose incoming side lifts them to HUB_DEGREE distinct incident relations.
    """
    found: set[str] = set()

    def extra(node: str, inc: list[Relation]) -> int:
        """Count a node's non-self-loop relations in an incoming page.

        @param node (str): the entity id.
        @param inc (list[Relation]): the incoming relations.
        @return (int): how many are not self-loops.
        """
        return sum(1 for r in inc if r.from_entity != node)

    for chunk in _waves(nodes, HUB_DEGREE):
        if len(chunk) == 1:
            n = chunk[0]
            inc = await _ops.list_relations(
                graph.store, ns, from_entity=None, type=None, to_entity=n, skip=0, limit=_incoming_limit(out[n], n)
            )
            if len(out[n]) + extra(n, inc) >= HUB_DEGREE:
                found.add(n)
            continue
        page = HUB_DEGREE * len(chunk)
        rows = await _ops.list_relations(
            graph.store, ns, from_entity=None, type=None, to_entity=None, skip=0, limit=page, to_in=chunk
        )
        grouped = {n: [rel for rel in rows if rel.to_entity == n] for n in chunk}
        uncertain = []
        for n in chunk:
            if len(out[n]) + extra(n, grouped[n]) >= HUB_DEGREE:
                found.add(n)
            elif len(rows) == page:
                uncertain.append(n)
        for wave in _waves(uncertain):
            probed = await asyncio.gather(
                *(
                    _ops.list_relations(
                        graph.store,
                        ns,
                        from_entity=None,
                        type=None,
                        to_entity=n,
                        skip=0,
                        limit=_incoming_limit(out[n], n),
                    )
                    for n in wave
                )
            )
            for n, inc in zip(wave, probed, strict=False):
                if len(out[n]) + extra(n, inc) >= HUB_DEGREE:
                    found.add(n)
    return found


async def _probe_hubs_as_of(graph: SelfGraph, ns: str, nodes: list[str], as_of: AsOf) -> set[str]:
    """Probe the nodes under the hub bar, each in bounded pages of versions valid at as_of.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param nodes (list[str]): the entity ids to probe.
    @param as_of (AsOf): the time the counted versions must be valid at.
    @return (set[str]): the nodes with at least HUB_DEGREE incident relations valid at as_of.
    """
    found: set[str] = set()
    for wave in _waves(nodes):
        flags = await asyncio.gather(*(_degree_as_of(graph, ns, n, as_of) for n in wave))
        found.update(n for n, hit in zip(wave, flags, strict=False) if hit)
    return found


async def _degree_as_of(graph: SelfGraph, ns: str, node: str, as_of: AsOf) -> bool:
    """Stream one boundary node's incident relation versions in bounded pages until HUB_DEGREE distinct ids.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param node (str): the entity id to probe.
    @param as_of (AsOf): the time the counted versions must be valid at.
    @return (bool): True when the node reaches HUB_DEGREE distinct incident relation ids at as_of.
    """
    seen: set[str] = set()
    for side in ("from_id", "to_id"):
        skip = 0
        carry: list[dict] = []
        while True:
            if side == "from_id":
                raw = await graph.store.match_edges(
                    ns,
                    from_label=L_ENTITY,
                    to_label=L_ENTITY,
                    from_id=node,
                    skip=skip,
                    limit=HUB_DEGREE,
                )
            else:
                raw = await graph.store.match_edges(
                    ns,
                    from_label=L_ENTITY,
                    to_label=L_ENTITY,
                    to_id=node,
                    skip=skip,
                    limit=HUB_DEGREE,
                )
            skip += len(raw)
            rows = carry + raw
            carry = []
            if len(raw) == HUB_DEGREE and rows:
                last = rows[-1]["props"]["id"]
                cut = len(rows)
                while cut > 0 and rows[cut - 1]["props"]["id"] == last:
                    cut -= 1
                carry = rows[cut:]
                rows = rows[:cut]
            if not await _count_as_of(graph, ns, side, rows, as_of, seen):
                return True
            if len(raw) < HUB_DEGREE:
                break
    return len(seen) >= HUB_DEGREE


async def _count_as_of(graph: SelfGraph, ns: str, side: str, rows: list[dict], as_of: AsOf, seen: set[str]) -> bool:
    """Add one page's relation ids valid at as_of and alive to a degree set, short of HUB_DEGREE.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param side (str): "from_id" or "to_id", the end the node is on.
    @param rows (list[dict]): the completed edge version rows of one page.
    @param as_of (AsOf): the time the counted versions must be valid at.
    @param seen (set[str]): the distinct relation ids counted so far.
    @return (bool): False when seen reached HUB_DEGREE ids, True to keep reading.
    """
    completed = [e for e in rows if _ops._is_relation_type(e["type"])]
    picked = _ops._pick_as_of(completed, _ops._relation_of, as_of)
    if _ops.explicit(as_of) is None:
        for rel in picked:
            seen.add(rel.id)
        return len(seen) < HUB_DEGREE
    others = [r.to_entity if side == "from_id" else r.from_entity for r in picked]
    alive = set(await _ops._nodes_by_id(graph.store, ns, L_ENTITY, list(dict.fromkeys(others)))) if others else set()
    for rel, other in zip(picked, others, strict=False):
        if other in alive:
            seen.add(rel.id)
    return len(seen) < HUB_DEGREE


async def _prefetch(
    graph: SelfGraph, ns: str, seed_ids: list[str], depth: int, limit: int, as_of: AsOf | None = None
) -> dict[str, list[Relation]]:
    """Load the adjacency of entities within depth - 1 hops of the seeds, one batched query per hop.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param seed_ids (list[str]): entity ids to start from.
    @param depth (int): the maximum number of hops from a seed.
    @param limit (int): the most entities to prefetch.
    @param as_of (AsOf | None): load the relations valid at this time instead of the current ones.
    @return (dict[str, list[Relation]]): each prefetched entity's adjacent relations.
    """
    adjacency: dict[str, list[Relation]] = {}
    level = list(dict.fromkeys(seed_ids))
    seen = set(level)
    for _ in range(depth):
        level = level[: max(0, limit - len(adjacency))]
        if not level:
            break
        adjacency.update(await _neighbors(graph, ns, level, as_of))
        following = []
        for node in level:
            for rel in adjacency[node]:
                other = rel.to_entity if rel.from_entity == node else rel.from_entity
                if other not in seen:
                    seen.add(other)
                    following.append(other)
        level = following
    return adjacency


async def _visible_at(
    graph: SelfGraph, ns: str, entities: Iterable[Entity], as_of: AsOf, preferences: list[Preference]
) -> set[str]:
    """List the entities visible at a point in time on the valid-time axis.

    An entity is visible when it was stored by then (and by as_of.known when set), or when it is named by a relation,
    preference, or decision valid then.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param entities (Iterable[Entity]): the entities to judge.
    @param as_of (AsOf): the valid time, and the time the graph knew it by.
    @param preferences (list[Preference]): the preference versions valid at as_of.
    @return (set[str]): the ids of the visible entities.
    """
    referenced = {r for p in preferences for r in (p.subject_entity, p.value_entity, p.about_entity) if r}
    visible: set[str] = set()
    late: list[str] = []
    by_id = {entity.id: entity for entity in entities}
    for entity in by_id.values():
        if (
            entity.created_at <= as_of.valid and _ops._known_by(entity.created_at, as_of.known)
        ) or entity.id in referenced:
            visible.add(entity.id)
        else:
            late.append(entity.id)
    for start in range(0, len(late), _PAGE):
        chunk = late[start : start + _PAGE]
        visible.update(r.from_entity for r in await _ops.relations_as_of(graph.store, ns, as_of, from_in=chunk))
        visible.update(r.to_entity for r in await _ops.relations_as_of(graph.store, ns, as_of, to_in=chunk))
        traces = await _ops.get_traces(
            graph.store, ns, sorted(await _ops._traces_naming_entities(graph.store, ns, chunk))
        )
        chunk_ids = set(chunk)
        for trace in traces:
            if _ops.effective_time(trace) > as_of.valid or not _ops._known_by(trace.created_at, as_of.known):
                continue
            for eid in (trace.actor_entity, trace.outcome_entity, *trace.alternative_entities):
                entity = by_id.get(eid) if eid else None
                if entity is not None and eid in chunk_ids and _ops._known_by(entity.created_at, as_of.known):
                    visible.add(eid)
    return visible


async def _adjacent(
    graph: SelfGraph, ns: str, nodes: list[str], as_of: AsOf | None, direction: str = "both"
) -> tuple[list[Relation], list[Relation]]:
    """Fetch the requested relations, reading both directions concurrently when needed.

    With as_of, each relation is read as the version valid then; its other entity is visible through it, so only
    one whose other entity is gone is dropped.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param nodes (list[str]): the entity ids to expand.
    @param as_of (AsOf | None): read the relations valid at this time instead of the current ones.
    @param direction (str): read outgoing, incoming or both sides.
    @return (tuple[list[Relation], list[Relation]]): the outgoing and the incoming relations.
    """
    if as_of is None:
        fetch = partial(_ops.list_relations, graph.store, ns, from_entity=None, type=None, to_entity=None)
        page = getattr(graph.store, "page_rows", _PAGE)
        if direction == "out":
            return await _paged(partial(fetch, from_in=nodes), page), []
        if direction == "in":
            return [], await _paged(partial(fetch, to_in=nodes), page)
        out, inc = await asyncio.gather(
            _paged(partial(fetch, from_in=nodes), page), _paged(partial(fetch, to_in=nodes), page)
        )
        return out, inc
    history = partial(_ops.relations_as_of, graph.store, ns, as_of, count_sources=True)
    if direction == "out":
        out, inc = await history(from_in=nodes), []
    elif direction == "in":
        out, inc = [], await history(to_in=nodes)
    else:
        out, inc = await asyncio.gather(history(from_in=nodes), history(to_in=nodes))
    if _ops.explicit(as_of) is None:
        return out, inc
    others = list(dict.fromkeys([*(r.to_entity for r in out), *(r.from_entity for r in inc)]))
    alive = set(await _ops._nodes_by_id(graph.store, ns, L_ENTITY, others))
    return [r for r in out if r.to_entity in alive], [r for r in inc if r.from_entity in alive]


async def _neighbors(
    graph: SelfGraph, ns: str, nodes: list[str], as_of: AsOf | None = None, direction: str = "both"
) -> dict[str, list[Relation]]:
    """Fetch each entity's requested relations; one-sided queries, as OR scans every edge.

    Each page of entities is read as a few smaller id batches in parallel, which engines that serve one query per
    session run on separate cores.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param nodes (list[str]): the entity ids to expand.
    @param as_of (AsOf | None): read the relations valid at this time instead of the current ones.
    @param direction (str): read outgoing, incoming or both sides.
    @return (dict[str, list[Relation]]): each entity's adjacent relations.
    """
    outgoing: dict[str, list[Relation]] = {n: [] for n in nodes}
    incoming: dict[str, list[Relation]] = {n: [] for n in nodes}
    for start in range(0, len(nodes), _PAGE):
        chunk = nodes[start : start + _PAGE]
        size = -(-_PAGE // _NEIGHBOR_PARTS)
        parts = [chunk[i : i + size] for i in range(0, len(chunk), size)]
        for out, inc in await asyncio.gather(*(_adjacent(graph, ns, part, as_of, direction) for part in parts)):
            for rel in out:
                outgoing[rel.from_entity].append(rel)
            for rel in inc:
                if direction == "in" or rel.from_entity != rel.to_entity:
                    incoming[rel.to_entity].append(rel)
    return {n: outgoing[n] + incoming[n] for n in nodes}


async def _conflicts(
    graph: SelfGraph, ns: str, relations: Iterable[Relation], as_of: AsOf | None
) -> list[RelationConflict]:
    """Find the endpoints of some relations that hold more relations of a type than the schema's max_count allows.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param relations (Iterable[Relation]): the relations whose constrained endpoints are checked.
    @param as_of (AsOf | None): count the relations valid at this time instead of the current ones.
    @return (list[RelationConflict]): each over-cap endpoint with its relation ids, by endpoint, type, then side.
    """
    caps = contradiction_caps(graph.schema)
    slots = {key: limit for r in relations for key, limit in _ops._cap_slots(caps, r.type, r.from_entity, r.to_entity)}
    if not slots:
        return []
    adjacency = await _neighbors(graph, ns, sorted({endpoint for _, _, endpoint in slots}), as_of)
    found = []
    for (canonical, side, endpoint), limit in slots.items():
        held = sorted(
            r.id
            for r in adjacency[endpoint]
            if (cap := caps.get(r.type)) is not None
            and cap.canonical == canonical
            and (r.from_entity if side == "from" else r.to_entity) == endpoint
        )
        if len(held) > limit:
            found.append(
                RelationConflict(
                    endpoint=endpoint, side=cast(Literal["from", "to"], side), type=canonical, relations=held
                )
            )
    return sorted(found, key=lambda c: (c.endpoint, c.type, c.side))


def _preference_conflicts(preferences: Iterable[Preference]) -> list[RelationConflict]:
    """Find the subjects whose key holds more than one value with the same stance among some preferences.

    @param preferences (Iterable[Preference]): the collected preferences, valid at the read's time.
    @return (list[RelationConflict]): each such subject on the from side, typed by stance edge and key, with the ids
        of the preferences in effect at the same time as one with another value, by subject then type.
    """
    groups: dict[tuple[str, str], list[Preference]] = {}
    for p in preferences:
        groups.setdefault((p.subject_entity, f"{preference_edge_type(p.stance)}:{p.key}"), []).append(p)

    def overlap(a: Preference, b: Preference) -> bool:
        return a.value_entity != b.value_entity and all(
            x.invalidated_at is None or _ops.effective_time(y) < x.invalidated_at for x, y in ((a, b), (b, a))
        )

    found = []
    for (subject, kind), held in sorted(groups.items()):
        ids = sorted(p.id for p in held if any(overlap(p, q) for q in held))
        if ids:
            found.append(RelationConflict(endpoint=subject, side="from", type=kind, relations=ids))
    return found


async def _load(graph: SelfGraph, ns: str, known: dict[str, Entity], ids: Iterable[str]) -> None:
    """Read the entities not loaded yet into known, a batch of ids per query; a deleted one stays absent.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param known (dict[str, Entity]): the entities loaded so far, by id, updated in place.
    @param ids (Iterable[str]): the entity ids needed.
    @return (None): nothing.
    """
    missing = [eid for eid in dict.fromkeys(ids) if eid not in known]
    for eid, props in (await _ops._nodes_by_id(graph.store, ns, L_ENTITY, missing)).items():
        known[eid] = decode_entity(props)


def _within(relations, nodes) -> list[Relation]:
    """Keep only the relations whose two endpoints are both among the given entities.

    @param relations (Iterable[Relation]): the candidate relations.
    @param nodes (Container[str]): the entity ids that were kept.
    @return (list[Relation]): the relations with both endpoints kept.
    """
    return [r for r in relations if r.from_entity in nodes and r.to_entity in nodes]


def _ppr_rank(
    seeds: list[tuple[Entity, float]], nodes, relations: list[Relation], blocked: Collection[str] = ()
) -> dict[str, int]:
    """Rank entities by personalized PageRank over source-weighted undirected edges, restarting at the seeds.

    @param seeds (list[tuple[Entity, float]]): seed entities with their scores.
    @param nodes (Iterable[str]): the entity ids collected by traversal, in traversal order.
    @param relations (list[Relation]): the relations collected by traversal.
    @param blocked (Collection[str]): entities the walk may reach but not pass through, such as skipped hubs.
    @return (dict[str, int]): each entity's rank by PageRank mass, 0 for the highest.
    """
    order = list(dict.fromkeys(nodes))
    nodes = set(order)
    total = _sum(score for e, score in seeds if e.id in nodes)
    if not nodes or total <= 0:
        return {n: i for i, n in enumerate(sorted(nodes))}
    teleport = {e.id: score / total for e, score in seeds if e.id in nodes}
    edges: dict[str, dict[str, float]] = {n: {} for n in order}
    for r in relations:
        if r.from_entity in nodes and r.to_entity in nodes and r.from_entity != r.to_entity:
            weight = float(max(1, r.source_count))
            edges[r.from_entity][r.to_entity] = edges[r.from_entity].get(r.to_entity, 0.0) + weight
            edges[r.to_entity][r.from_entity] = edges[r.to_entity].get(r.from_entity, 0.0) + weight
    mass = dict.fromkeys(order, 0.0) | teleport
    for _ in range(_PPR_MAX_ITERATIONS):
        nxt = {n: (1 - _PPR_DAMPING) * teleport.get(n, 0.0) for n in order}
        for n, m in mass.items():
            out = {} if n in blocked else edges[n]
            if out:
                norm = _PPR_DAMPING * m / _sum(out.values())
                for other, weight in out.items():
                    nxt[other] += norm * weight
            else:
                for s, w in teleport.items():
                    nxt[s] += _PPR_DAMPING * m * w
        delta = _sum(abs(nxt[n] - mass[n]) for n in order)
        mass = nxt
        if delta < _PPR_TOLERANCE:
            break
    return {n: i for i, n in enumerate(sorted(nodes, key=lambda n: (-mass[n], n)))}


def _decision_refs(d: DecisionTrace) -> list[str]:
    """Return the entity ids a decision names: actor, outcome, alternatives, and step endpoints.

    @param d (DecisionTrace): the decision trace.
    @return (list[str]): the named entity ids.
    """
    steps = (eid for step in d.steps for eid in (step.from_entity, step.to_entity))
    return [r for r in (d.actor_entity, d.outcome_entity, *d.alternative_entities, *steps) if r]


def _nearest(d: DecisionTrace, dist: dict[str, int]) -> int:
    """Rank a decision by its nearest named entity.

    @param d (DecisionTrace): the decision trace.
    @param dist (dict[str, int]): each entity's closeness rank to the query, lower first.
    @return (int): the lowest rank among the entities it names, or one past the last rank when none was reached.
    """
    return min((dist.get(r, len(dist) + 1) for r in _decision_refs(d)), default=len(dist) + 1)


async def _collect_decisions(
    graph: SelfGraph,
    ns: str,
    relation_ids: set[str],
    dist: dict[str, int],
    as_of: AsOf | None = None,
) -> tuple[list[DecisionTrace], set[str]]:
    """Return decision traces that use a collected relation as a step or name a reached entity, nearest first.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to search.
    @param relation_ids (set[str]): the relation ids collected during traversal.
    @param dist (dict[str, int]): each reached entity's closeness rank, matched as actor, outcome, or alternative.
    @param as_of (AsOf | None): keep only traces effective by its valid time and written by its known time, each with
        the status it had then.
    @return (tuple[list[DecisionTrace], set[str]]): the matching traces, by nearest named entity, those not reversed
        first, then id, and the ids of those reached through a step.
    """
    if not relation_ids and not dist:
        return [], set()
    stepped, named = await asyncio.gather(
        _ops._traces_touching_relations(graph.store, ns, sorted(relation_ids)),
        _ops._traces_naming_entities(graph.store, ns, sorted(dist)),
    )
    traces = _traces_at(await _ops.get_traces(graph.store, ns, sorted(set(stepped) | named)), as_of)
    return sorted(traces, key=lambda t: (_nearest(t, dist), t.status == "reversed", t.id)), set(stepped)


def _traces_at(traces: list[DecisionTrace], as_of: AsOf | None) -> list[DecisionTrace]:
    """Keep the decisions effective by a time and written by its known time, each with the status it had then.

    @param traces (list[DecisionTrace]): the decisions as stored now.
    @param as_of (AsOf | None): the time of the read, or None for now.
    @return (list[DecisionTrace]): the decisions kept, in order.
    """
    if as_of is None:
        return traces
    return [
        _ops.trace_as_of(t, as_of)
        for t in traces
        if _ops.effective_time(t) <= as_of.valid and _ops._known_by(t.created_at, as_of.known)
    ]


async def _decisions_at(graph: SelfGraph, ns: str, as_of: AsOf | None) -> list[DecisionTrace]:
    """Read every decision of a namespace as it stood at a time (see _traces_at).

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param as_of (AsOf | None): the time of the read, or None for now.
    @return (list[DecisionTrace]): the decisions, by id.
    """
    rows = [row async for page in _ops.scan_nodes(graph.store, ns, L_TRACE) for row in page]
    return _traces_at(await _ops.decode_traces(graph.store, ns, rows), as_of)


def _decision_text(d: DecisionTrace) -> str:
    """Join the words of a decision: its title, summary, and rationale.

    @param d (DecisionTrace): the decision.
    @return (str): the text.
    """
    return " ".join(part for part in (d.title, d.summary, d.rationale) if part)


async def _record_seeds(
    graph: SelfGraph,
    ns: str,
    tokens: set[str],
    scored: list[tuple[Entity, float]],
    k: int,
    as_of: AsOf | None,
    asked: AsOf | None,
    valid: list[Preference] | None,
) -> tuple[list[tuple[Entity, float]], list[DecisionTrace]]:
    """Add seeds from the preferences whose key, or decisions whose title, summary or rationale, holds a query stem.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param tokens (set[str]): the content tokens from the query.
    @param scored (list[tuple[Entity, float]]): the entity seeds, best first.
    @param k (int): the maximum number of seeds.
    @param as_of (AsOf | None): the time of the read, a default read's scheduled time included, or None for now.
    @param asked (AsOf | None): the time the caller asked for, or None for a default read.
    @param valid (list[Preference] | None): the preference versions valid at asked, or None for a default read.
    @return (tuple[list[tuple[Entity, float]], list[DecisionTrace]]): the entity seeds, then up to k in all of the
        subjects and values of those preferences and the actors, outcomes, and alternatives of those decisions, scored
        by the query stems their record holds, most first, then by record id; and those decisions, in that order. A
        stem that more than k records hold is too common to pick records and is not counted while another stem matches
        a record, and only the first k less the entity seeds records are used.
    """
    terms = _stems(tokens)
    if not terms or len(scored) >= k:
        return scored, []
    prefs = valid if valid is not None else await _ops.preferences_as_of(graph.store, ns, as_of)
    held: list[tuple[set[str], str, list[str], DecisionTrace | None]] = [
        (terms & _stems(_tokens(p.key)), p.id, [p.subject_entity, p.value_entity], None) for p in prefs
    ]
    for d in await _decisions_at(graph, ns, as_of):
        held.append((terms & _stems(_tokens(_decision_text(d))), d.id, _decision_refs(d), d))
    common = {t for t in terms if sum(t in h for h, *_ in held) > k}
    if not any(h - common for h, *_ in held):
        common = set()
    records = [(len(h - common), rid, refs, d) for h, rid, refs, d in held]
    records = [r for r in sorted(records, key=lambda r: (-r[0], r[1])) if r[0]][: k - len(scored)]
    have = {e.id for e, _ in scored}
    ranked: dict[str, float] = {}
    for hits, _, refs, _ in records:
        for eid in refs:
            if eid not in have:
                ranked.setdefault(eid, float(hits))
    known: dict[str, Entity] = {}
    await _load(graph, ns, known, ranked)
    found = [known[eid] for eid in ranked if eid in known]
    if asked is not None:
        visible = await _visible_at(graph, ns, found, asked, valid or [])
        found = [e for e in found if e.id in visible]
    matched = [d for *_, d in records if d is not None]
    return [*scored, *((e, ranked[e.id]) for e in found[: k - len(scored)])], matched


def _queried_types(
    stored: Iterable[str], schema: Schema | None, query: str, stems: set[str], synonyms: bool, partial: bool
) -> tuple[list[str], set[str]]:
    """Pick the relation types a query names, by the type, a schema alias, or a schema synonym.

    @param stored (Iterable[str]): the stored relation types.
    @param schema (Schema | None): the active schema.
    @param query (str): the query text; a synonym of several words must stand in it side by side.
    @param stems (set[str]): the query's stems.
    @param synonyms (bool): also match the schema's synonyms.
    @param partial (bool): when the query spells no type, take those whose name holds every query stem.
    @return (tuple[list[str], set[str]]): the matching types, sorted, and the stems of the names that matched. A name
        of a type with no stored relation gives neither.
    """
    forms = {rtype: relation_type_forms(rtype, schema) for rtype in sorted(stored)}
    held = {n for names in forms.values() for n in names}
    named: set[str] = set()
    words: set[str] = set()
    if synonyms:
        phrases, said = relation_phrases(schema, _phrase), [_phrase(query)]
        for form, terms in schema_forms(schema)["relation"].items():
            if spells(form, stems, _tokens) and _says(form, phrases, said):
                names = held.intersection(n for term, _ in terms for n in relation_type_forms(term, schema))
                if names:
                    named |= names
                    words |= _stems(_tokens(form))
    spelled = {n for n in held if spells(n, stems, _tokens)}
    found = [t for t, names in forms.items() if names & (named | spelled)]
    if found or not partial:
        return found, words.union(*(_stems(_tokens(n)) for n in spelled))
    return [t for t, names in forms.items() if any(stems <= _stems(_tokens(n)) for n in names)], stems


async def _stored_relation_types(graph: SelfGraph, ns: str, asked: AsOf | None) -> set[str] | None:
    """List the relation types a read may find, kept on the graph until the namespace's write token changes.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param asked (AsOf | None): the time the caller asked for, or None for a default read.
    @return (set[str] | None): the current types, or with asked the types of every relation version, or None for a
        namespace with no index.
    """
    if asked is None:
        index = await _answer_index(graph, ns)
        return None if index is None else set((await index[1]())["relation_types"])
    if await _seed_index(graph, ns) is None:
        return None
    token = graph._seed_index[ns][0]
    held = graph._relation_types.get(ns)
    if held is None or held[0] != token:
        held = token, await _ops.relation_types_ever(graph.store, ns)
        graph._relation_types[ns] = held
    return held[1]


async def _relation_seeds(
    graph: SelfGraph,
    ns: str,
    query: str,
    tokens: set[str],
    scored: list[tuple[Entity, float]],
    k: int,
    synonyms: bool,
    as_of: AsOf | None,
    asked: AsOf | None,
    valid: list[Preference] | None,
    follow: frozenset[str] | None = None,
) -> list[tuple[Entity, float]]:
    """Seed the entities at both ends of the relations whose type the query names.

    A store that reads seed candidates and a namespace with no seed index give no seeds, since listing their relation
    types would read every relation. Nor does a query whose other words match a seed: `who owns payments` asks about
    the payments entity, not about every OWNS relation. When its other words match nothing, the query gives seeds only
    if it writes a type it names as stored, as `What WORKS_AT relationships are recorded?` does. A type with no
    relation at the time of the read is ignored.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param query (str): the query text.
    @param tokens (set[str]): the content tokens from the query.
    @param scored (list[tuple[Entity, float]]): the other seeds; with none, a type matches on part of its name too.
    @param k (int): the maximum number of seeds, the others included.
    @param synonyms (bool): also match the schema's synonyms.
    @param as_of (AsOf | None): the time of the read, a default read's scheduled time included, or None for now.
    @param asked (AsOf | None): the time the caller asked for, or None for a default read.
    @param valid (list[Preference] | None): the preference versions valid at asked, or None for a default read.
    @param follow (frozenset[str] | None): the relation types the walk keeps, the only ones that seed, or None for all.
    @return (list[tuple[Entity, float]]): up to _RELATION_SEEDS more seeds at score 1.0, taking one relation of each
        type in turn, in id order.
    """
    stems, room = _stems(tokens), min(_RELATION_SEEDS, k - len(scored))
    if not stems or room <= 0 or getattr(graph.store, "seed_candidates", None) is not None:
        return []
    stored = await _stored_relation_types(graph, ns, asked)
    if stored is None:
        return []
    docs = [_entity_doc(entity) for entity, _ in scored]
    written = set(_WRITTEN_TYPE.findall(query))
    read: dict[str, list[Relation]] = {}
    while True:
        live = [t for t in stored if read.get(t) != []]
        types, words = _queried_types(live, graph.schema, query, stems, synonyms, not scored)
        others = {t for t in tokens if stem(t) not in words and t not in _RELATION_ASKING}
        types = [t for t in types if follow is None or t in follow]
        if others and (written.isdisjoint(types) or any(_matched(others, folded, _stems(doc)) for folded, doc in docs)):
            return []
        unread = [t for t in types[:_RELATION_SEEDS] if t not in read]
        if not unread:
            break
        for rtype in unread:
            read[rtype] = await _ops.list_relations(
                graph.store, ns, from_entity=None, type=rtype, to_entity=None, skip=0, limit=_RELATION_SEEDS, at=as_of
            )
    listed = [read[t] for t in types[:_RELATION_SEEDS]]
    have = {e.id for e, _ in scored}
    turns = [rels[i] for i in range(_RELATION_SEEDS) for rels in listed if i < len(rels)]
    ids = dict.fromkeys(eid for rel in turns for eid in (rel.from_entity, rel.to_entity) if eid not in have)
    known: dict[str, Entity] = {}
    await _load(graph, ns, known, ids)
    found = [known[eid] for eid in ids if eid in known]
    if asked is not None:
        visible = await _visible_at(graph, ns, found, asked, valid or [])
        found = [e for e in found if e.id in visible]
    return [(e, 1.0) for e in found[:room]]


async def _visible_decisions(
    graph: SelfGraph,
    ns: str,
    known: dict[str, Entity],
    decisions: list[DecisionTrace],
    asked: AsOf,
    valid: list[Preference],
) -> list[DecisionTrace]:
    """Keep the decisions whose every named entity is visible at a time the caller asked for.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param known (dict[str, Entity]): the entities loaded so far, by id, updated in place.
    @param decisions (list[DecisionTrace]): the decisions.
    @param asked (AsOf): the time the caller asked for.
    @param valid (list[Preference]): the preference versions valid then.
    @return (list[DecisionTrace]): the decisions kept, in order.
    """
    refs = {r for d in decisions for r in _decision_refs(d)}
    await _load(graph, ns, known, sorted(refs))
    found = [known[eid] for eid in sorted(refs) if eid in known]
    visible = await _visible_at(graph, ns, found, asked, valid)
    return [d for d in decisions if all(r in visible for r in _decision_refs(d))]


async def _visible_ids(graph: SelfGraph, entities: list[Entity], as_of: AsOf) -> set[str]:
    """List the entities visible at a point in time, reading the preferences only when one was stored later.

    @param graph (SelfGraph): the open graph.
    @param entities (list[Entity]): the entities to judge.
    @param as_of (AsOf): the valid time, and the time the graph knew it by.
    @return (set[str]): the ids of the visible entities.
    """
    late = any(e.created_at > as_of.valid or not _ops._known_by(e.created_at, as_of.known) for e in entities)
    preferences = await _ops.preferences_as_of(graph.store, graph.namespace, as_of) if late else []
    return await _visible_at(graph, graph.namespace, entities, as_of, preferences)


async def entity_at(graph: SelfGraph, entity: Entity, as_of: AsOf) -> Entity | None:
    """Return an entity as it stood at a point in time, by the rules retrieve reads entities with.

    @param graph (SelfGraph): the open graph.
    @param entity (Entity): the entity as stored now.
    @param as_of (AsOf): the valid time, and the time the graph knew it by.
    @return (Entity | None): the entity with the properties it held then, or None when it was not visible then.
    """
    if entity.id not in await _visible_ids(graph, [entity], as_of):
        return None
    [held] = await _ops.entities_as_of(graph.store, graph.namespace, [entity], as_of)
    return held


async def decision_at(graph: SelfGraph, trace: DecisionTrace, as_of: AsOf) -> DecisionTrace | None:
    """Return a decision trace when retrieve would show it at a point in time.

    @param graph (SelfGraph): the open graph.
    @param trace (DecisionTrace): the trace.
    @param as_of (AsOf): the valid time, and the time the graph knew it by.
    @return (DecisionTrace | None): the trace with the status it had then, or None when it took effect later or names
        an entity not visible then.
    """
    if _ops.effective_time(trace) > as_of.valid or not _ops._known_by(trace.created_at, as_of.known):
        return None
    known: dict[str, Entity] = {}
    await _load(graph, graph.namespace, known, _decision_refs(trace))
    visible = await _visible_ids(graph, list(known.values()), as_of)
    return _ops.trace_as_of(trace, as_of) if all(r in visible for r in _decision_refs(trace)) else None


def _quotable(version: dict | None, as_of: AsOf | None) -> bool:
    """Report whether a source version can supply passages: it exists, took effect by as_of, and was not replaced
    by a newer version of its source by then. With as_of.known, a version or replacement written later does not
    count.

    @param version (dict | None): the stored source version, or None when it is gone.
    @param as_of (AsOf | None): the point in time read, or None for now.
    @return (bool): True when its chunks may be quoted.
    """
    if version is None:
        return False
    if as_of is not None and (
        from_iso(version.get("event_time") or version["created_at"]) > as_of.valid
        or not _ops._known_by(from_iso(version["created_at"]), as_of.known)
    ):
        return False
    if as_of is None:
        return version.get("replaced_at") is None
    return not any(
        from_iso(r["at"]) <= as_of.valid
        and _ops._known_by(from_iso(r["known_at"]), as_of.known)
        and (
            not r["until"]
            or not _ops._known_by(from_iso(r["until"]), as_of.known)
            or from_iso(r["valid_until"]) > as_of.valid
        )
        for r in _stored_json(version, "replacements_json", [], list)
    )


async def _chunk_texts(
    graph: SelfGraph,
    ns: str,
    versions: list[str],
    read: dict[str, dict] | None = None,
) -> dict[str, list[tuple[str, str, str]]]:
    """Read the stripped, non-empty chunk texts of source versions in chunk order, a batch per query.

    @param graph (SelfGraph): the open graph to read.
    @param ns (str): the namespace to read.
    @param versions (list[str]): the source version ids.
    @param read (dict[str, dict] | None): filled with each chunk read, by id.
    @return (dict[str, list[tuple[str, str, str]]]): each source version's chunk sections, texts, and chunk ids, in
        chunk order.
    """
    edges = await _ops._edges_into(graph.store, ns, L_SOURCE_VERSION, L_CHUNK, "from_in", versions, type=R_HAS_CHUNK)
    chunks = await _ops._nodes_by_id(graph.store, ns, L_CHUNK, [e["to_id"] for e in edges])
    if read is not None:
        read.update(chunks)
    ordered: dict[str, list[tuple[int, str, str, str]]] = {sv: [] for sv in versions}
    for e in edges:
        chunk = chunks[e["to_id"]]
        text = (chunk.get("text") or "").strip()
        if text:
            ordered[e["from_id"]].append((int(chunk["index"]), chunk.get("section") or "", text, e["to_id"]))
    return {sv: [(section, text, cid) for _, section, text, cid in sorted(ordered[sv])] for sv in versions}


async def _collect_passages(
    graph: SelfGraph,
    ns: str,
    entities: list[Entity],
    dist: dict[str, int],
    query_tokens: set[str],
    as_of: AsOf | None,
    read: tuple[dict[str, list[dict]], dict[str, dict | None]],
    texts_read: dict[str, list[tuple[str, str, str]]],
    chunks: dict[str, dict],
    sources: Collection[str] | None,
    facts: Mapping[str, int],
) -> list[list[tuple[str, str]]]:
    """Rank the source passages behind the entities and facts of an entity_ids read by the entities' names.

    @param graph (SelfGraph): the open graph to read.
    @param ns (str): the namespace to read.
    @param entities (list[Entity]): the collected entities.
    @param dist (dict[str, int]): each entity's closeness rank to the query, lower first (hops, or PageRank rank).
    @param query_tokens (set[str]): the content tokens from the query.
    @param as_of (AsOf | None): skip source versions that took effect after its valid time or were written after its
        known time.
    @param read (tuple[dict[str, list[dict]], dict[str, dict | None]]): filled with the evidence records read
        by target and the source versions read by id (None for one not stored), so _evidence_sources and _attach_sources
        read them once.
    @param texts_read (dict[str, list[tuple[str, str, str]]]): filled with the chunk texts read by source
        version, so _superseded_passages reads them once.
    @param chunks (dict[str, dict]): filled with each chunk read, by id, so _attach_sources reads them once.
    @param sources (Collection[str] | None): quote only the versions of these sources, or None for all.
    @param facts (Mapping[str, int]): the closeness rank of each collected fact: the passages behind those count too,
        and those that hold no query term are kept after the ones that do.
    @return (list[list[tuple[str, str]]]): each distinct passage text with the chunk id of every copy, nearest copy
        first, most query-relevant passage first; a version replaced by a newer one of its source (insert.text with
        replace_source) by then is skipped.
    """
    rows_of, versions_of = read
    far = len(dist) + 1
    terms = _stems(query_tokens)
    near = {e.id: dist.get(e.id, far) for e in entities if not e.placeholder} | dict(facts)
    ordered = sorted(near, key=near.__getitem__)
    ordinal = {tid: i for i, tid in enumerate(ordered)}
    rank = [near[tid] for tid in ordered]
    usable: dict[str, bool] = {}
    earliest: dict[str, tuple[int, int]] = {}
    seen: dict[str, int] = {}
    for batch in _ops._batches(ordered):
        fetch = partial(graph.store.match_nodes, ns, L_EVIDENCE, any_of={"target_id": batch})
        rows_of.update((eid, []) for eid in batch)
        async for rows in _ops._pages(fetch):
            unseen = list(dict.fromkeys(r["source_version"] for r in rows if r["source_version"] not in usable))
            versions = await _ops._nodes_by_id(graph.store, ns, L_SOURCE_VERSION, unseen)
            versions_of.update((sv, versions.get(sv)) for sv in unseen)
            usable.update(
                (sv, _quotable(v, as_of) and (sources is None or (v or {}).get("source_id") in sources))
                for sv, v in ((sv, versions.get(sv)) for sv in unseen)
            )
            for row in rows:
                rows_of[row["target_id"]].append(row)
                target = row["target_id"]
                pos = seen.get(target, 0)
                seen[target] = pos + 1
                sv = row["source_version"]
                if not usable[sv]:
                    continue
                if as_of is not None and not _ops._known_by(from_iso(row.get("created_at")), as_of.known):
                    continue
                key = (ordinal[target], pos)
                prev = earliest.get(sv)
                if prev is None or key < prev:
                    earliest[sv] = key
    sv_dist: dict[str, int] = {sv: rank[o] for sv, (o, _) in sorted(earliest.items(), key=lambda kv: kv[1])}

    stats = None
    seen_texts: set[str] = set()
    retained: list[dict[str, list[tuple[str, str, str]]]] = []
    for batch in _ops._batches(list(sv_dist)):
        texts_by_version = await _chunk_texts(graph, ns, batch, chunks)
        retained.append(texts_by_version)
        texts_read.update(texts_by_version)
        docs = []
        for texts in texts_by_version.values():
            for section, text, _ in texts:
                passage = _quoted(section, text)
                digest = content_hash(passage.encode())
                if digest not in seen_texts:
                    docs.append(_passage_doc(section, text))
                    seen_texts.add(digest)
        stats = _count_stats(terms, docs, stats)
    idf, avgdl = _weights(stats or (0, 0, {}))
    seen_texts.clear()
    copies: dict[str, list[tuple[float, int, str]]] = {}
    for texts_by_version in retained:
        for sv, texts in texts_by_version.items():
            for section, text, cid in texts:
                score = _passage_score(terms, (), idf, _passage_doc(section, text), avgdl)[0]
                copies.setdefault(_quoted(section, text), []).append((-score, sv_dist[sv], cid))
    ranked = sorted((sorted(keys), text) for text, keys in copies.items())
    return [[(text, cid) for _, _, cid in keys] for keys, text in ranked]


def _fact_ranks(
    relations: list[Relation], preferences: list[Preference], decisions: list[DecisionTrace], dist: dict[str, int]
) -> dict[str, int]:
    """Rank each collected fact by its nearest entity.

    @param relations (list[Relation]): the collected relations.
    @param preferences (list[Preference]): the collected preferences.
    @param decisions (list[DecisionTrace]): the collected decisions.
    @param dist (dict[str, int]): each entity's closeness rank to the query, lower first.
    @return (dict[str, int]): the rank of each fact by id.
    """
    far = len(dist) + 1
    ranks = {r.id: min(dist.get(r.from_entity, far), dist.get(r.to_entity, far)) for r in relations}
    ranks.update((p.id, dist.get(p.subject_entity, far)) for p in preferences)
    ranks.update((d.id, _nearest(d, dist)) for d in decisions)
    return ranks


async def _passage_index(graph: SelfGraph, ns: str, terms: set[str], as_of: AsOf | None) -> PassageIndex | None:
    """Read the query's words from the store's index of current passages, when it keeps one.

    @param graph (SelfGraph): the open graph to read.
    @param ns (str): the namespace to read.
    @param terms (set[str]): the query stems.
    @param as_of (AsOf | None): the point in time read, which only a scan can serve, or None for now.
    @return (PassageIndex | None): the current chunks and the query stems each holds, or None to scan the passages.
    """
    read = getattr(graph.store, "passage_index", None)
    if read is None or as_of is not None:
        return None
    return await read(ns, sorted(terms))


async def _look_again(look: Callable[[], Awaitable[_Found]]) -> _Found:
    """Look passages up, and once more when a newer release removes the word index of the file in the middle.

    @param look (Callable[[], Awaitable[_Found]]): the whole lookup, whose second run finds no index and reads in full.
    @return (_Found): what it found.
    """
    try:
        return await look()
    except StoreError as exc:
        if "no such table: passage_" not in str(exc):
            raise
    return await look()


async def _passage_source(
    graph: SelfGraph, ns: str, terms: set[str], as_of: AsOf | None, sources: Collection[str] | None
) -> tuple[PassageSource, PassageIndex]:
    """Read the quotable passages and the query stems they hold, from the store's index or by reading every chunk.

    @param graph (SelfGraph): the open graph to read.
    @param ns (str): the namespace to read.
    @param terms (set[str]): the query stems.
    @param as_of (AsOf | None): the point in time read, or None for now.
    @param sources (Collection[str] | None): read only the versions of these sources, or None for all.
    @return (tuple[PassageSource, PassageIndex]): where to read more words, and the index for the query stems.
    """
    index = await _passage_index(graph, ns, terms, as_of) if sources is None and not _lone_terms(terms) else None
    if index is not None:
        return cast(PassageSource, graph.store), index
    scan = _PassageScan(graph, ns, as_of, sources)
    return scan, await scan.passage_index(ns, sorted(terms))


def _words_in(held: Mapping[str, dict[int, tuple[int, int]]], no: int) -> dict[str, tuple[int, int]]:
    """List the query stems a chunk holds.

    @param held (Mapping[str, dict[int, tuple[int, int]]]): where each query stem stands, from a passage index.
    @param no (int): the chunk number.
    @return (dict[str, tuple[int, int]]): each stem's place and count, in first-occurrence order.
    """
    return {word: at for at, word in sorted((found[no], word) for word, found in held.items() if no in found)}


def _corpus(rows: PassageRows, same: Callable[[PassageRow], bytes]) -> _Corpus:
    """Measure the passages of an index, once for each read of its rows.

    @param rows (PassageRows): the chunks by number.
    @param same (Callable[[PassageRow], bytes]): the digest that chunks counted once in the corpus share, always the
        same one for the same rows.
    @return (_Corpus): how many distinct passages there are and their total length, the chunks that repeat an earlier
        one, and for each chunk whose text another one has, all chunks with that text.
    """
    if rows.corpus is None:
        lengths: dict[bytes, int] = {}
        texts: dict[bytes, list[int]] = {}
        repeats: set[int] = set()
        for no, row in rows.items():
            texts.setdefault(row.body, []).append(no)
            if same(row) in lengths:
                repeats.add(no)
            lengths[same(row)] = row.length
        twins = {no: group for group in texts.values() if len(group) > 1 for no in group}
        rows.corpus = _Corpus(len(lengths), sum(lengths.values()), repeats, twins)
    return rows.corpus


def _groups(nos: Iterable[int], twins: dict[int, list[int]]) -> list[list[int]]:
    """List the groups of chunks with the same text that some chunks belong to, each group once.

    @param nos (Iterable[int]): the chunk numbers.
    @param twins (dict[int, list[int]]): the chunks that share their text, from _corpus.
    @return (list[list[int]]): the groups, a chunk whose text no other has in one of its own.
    """
    found = (twins.get(no) or [no] for no in nos)
    return list({group[0]: group for group in found}.values())


def _contenders(
    index: PassageIndex,
    idf: dict[str, float],
    avgdl: float,
    twins: dict[int, list[int]],
    pairs: Sequence[tuple[str, str]],
    k: int,
) -> Iterable[int]:
    """Drop the chunks that cannot be among the best k, by their BM25 score and the most a phrase bonus can add to it.

    @param index (PassageIndex): the chunks and where each query stem stands.
    @param idf (dict[str, float]): each query stem's weight.
    @param avgdl (float): the average length.
    @param twins (dict[int, list[int]]): the chunks that share their text, which rank as one, from _corpus.
    @param pairs (Sequence[tuple[str, str]]): the query's adjacent stem pairs, whose bonus only a chunk with both earns.
    @param k (int): how many distinct texts the caller keeps.
    @return (Iterable[int]): the chunks to score exactly, a chunk's twins with it.
    """
    rows, held = index
    k1, b = _PASSAGE_BM25
    base, slope = k1 * (1 - b), k1 * b / avgdl
    rough: dict[int, float] = {}
    for word, found in held.items():
        weight = idf[word] * (k1 + 1)
        for no, (_, n) in found.items():
            rough[no] = rough.get(no, 0.0) + weight * n / (n + base + slope * rows[no].length)
    alone = heapq.nlargest(k, (score for no, score in rough.items() if no not in twins))
    if len(alone) < k:
        return rough
    for one, other in pairs:
        if one in held and other in held:
            for no in held[one].keys() & held[other].keys():
                rough[no] += (idf[one] + idf[other]) / 2
    kept = dict.fromkeys(no for no, score in rough.items() if score >= alone[-1] - _ROUGH_ERROR)
    for group in _groups(kept, twins):
        kept.update((twin, None) for twin in group if twin in rough)
    return kept


async def _score_rows(
    source: PassageSource,
    index: PassageIndex,
    terms: set[str],
    pairs: Sequence[tuple[str, str]],
    weights: tuple[dict[str, float], float],
    wanted: Iterable[int],
    parts: dict[int, ScoreParts] | None = None,
) -> dict[int, float]:
    """Score some chunks of a passage index in full, as _passage_score scores their text.

    @param source (PassageSource): what the index was read from.
    @param index (PassageIndex): the chunks and the query stems each holds.
    @param terms (set[str]): the query stems.
    @param pairs (Sequence[tuple[str, str]]): the query's adjacent stem pairs, from _query_pairs.
    @param weights (tuple[dict[str, float], float]): each query stem's weight, and the average length.
    @param wanted (Iterable[int]): the chunk numbers.
    @param parts (dict[int, ScoreParts] | None): filled with the BM25 and phrase parts of each score, by chunk number.
    @return (dict[int, float]): the scores, by chunk number, of those that hold a query stem.
    """
    rows, held = index
    idf, avgdl = weights
    wanted, places = set(wanted), {}
    for word, chunks in held.items():
        for no in chunks.keys() & wanted:
            places.setdefault(no, []).append((chunks[no], word))
    counted = {no: {word: at for at, word in sorted(found)} for no, found in places.items()}
    paired = [no for no, found in counted.items() if any(a in found and b in found for a, b in pairs)]
    orders = await source.passage_orders(paired) if paired else {}
    scores: dict[int, float] = {}
    for no, found in counted.items():
        score = _bm25_counts(terms, idf, (rows[no].length, {w: n for w, (_, n) in found.items()}), avgdl, _PASSAGE_BM25)
        next_to = [
            (idf[a] + idf[b]) / 2
            for a, b in (pairs if no in orders else ())
            if a in found and b in found and _follows(orders[no], found[a][0], found[b][0])
        ]
        bonus = _sum(next_to) if next_to else 0.0
        scores[no] = round(score + bonus, _SCORE_DIGITS) if next_to else score
        if parts is not None:
            parts[no] = ScoreParts(words=score, substring=0.0, phrase=bonus, link=0.0)
    return scores


async def _indexed_scores(
    source: PassageSource,
    index: PassageIndex,
    terms: set[str],
    pairs: Sequence[tuple[str, str]],
    same: Callable[[PassageRow], bytes],
    parts: dict[int, ScoreParts] | None = None,
    k: int | None = None,
) -> tuple[dict[int, float], dict[str, float], float]:
    """Score the chunks of a passage index that hold a query stem, as _passage_score scores their text.

    @param source (PassageSource): what the index was read from.
    @param index (PassageIndex): the chunks that make up the corpus and the query stems each holds.
    @param terms (set[str]): the query stems.
    @param pairs (Sequence[tuple[str, str]]): the query's adjacent stem pairs, from _query_pairs.
    @param same (Callable[[PassageRow], bytes]): the digest that chunks counted once in the corpus share.
    @param parts (dict[int, ScoreParts] | None): filled with the BM25 and phrase parts of each score, by chunk number.
    @param k (int | None): score only the chunks that can be among the best k texts, or None to score all.
    @return (tuple[dict[int, float], dict[str, float], float]): each such chunk's score by its number, each query
        stem's weight, and the average length.
    """
    rows, held = index
    corpus = _corpus(rows, same)
    df = {t: len(held.get(t, {})) - len(corpus.repeats & held.get(t, {}).keys()) for t in terms}
    idf, avgdl = _passage_weights((corpus.count, corpus.total, df))
    wanted = (
        dict.fromkeys(no for found in held.values() for no in found)
        if k is None
        else _contenders(index, idf, avgdl, corpus.twins, pairs, k)
    )
    return await _score_rows(source, index, terms, pairs, (idf, avgdl), wanted, parts), idf, avgdl


def _best_rows(index: PassageIndex, scores: dict[int, float], k: int) -> list[int]:
    """Rank the scored chunks, one per text at its lowest chunk id.

    @param index (PassageIndex): the chunks and the query stems each holds.
    @param scores (dict[int, float]): their scores.
    @param k (int): the most chunks to keep.
    @return (list[int]): the chunk numbers, best first, ties by chunk id.
    """
    rows, _ = index
    first: dict[bytes, int] = {}
    for no in scores:
        kept = first.get(rows[no].body)
        if kept is None or rows[no].id < rows[kept].id:
            first[rows[no].body] = no
    return heapq.nsmallest(k, first.values(), key=lambda no: (-scores[no], rows[no].id))


def _best_sections(index: PassageIndex, scores: dict[int, float], k: int, by: Literal["body", "quoted"]) -> list[int]:
    """Rank the scored chunks, one per text at the section it scores best under.

    @param index (PassageIndex): the chunks and the query stems each holds.
    @param scores (dict[int, float]): their scores.
    @param k (int): the most chunks to keep.
    @param by (Literal["body", "quoted"]): "body" for one per text, "quoted" for one per section and text.
    @return (list[int]): the chunk numbers, best first, ties by chunk id.
    """
    rows, _ = index
    best: dict[bytes, tuple[float, str, int]] = {}
    for no in scores:
        rank = (-scores[no], rows[no].id, no)
        text = getattr(rows[no], by)
        if text not in best or rank < best[text]:
            best[text] = rank
    return [no for _, _, no in heapq.nsmallest(k, best.values())]


async def _links(
    source: PassageSource,
    ns: str,
    index: PassageIndex,
    names: dict[int, dict[frozenset[str], str]],
    terms: set[str],
    scored: tuple[dict[int, float], dict[str, float], float],
) -> list[tuple[float, int, int, str]]:
    """Follow the names in the best passages to the other passages that hold them.

    A name counts when at least two and at most _LINK_SHARED chunks hold all of its stems, and counts more the fewer
    do. A passage reached this way is ranked by the passage it was reached from, its names, and the query stems it
    holds, those the first passage already covers counting less.

    @param source (PassageSource): what the index was read from.
    @param ns (str): the namespace.
    @param index (PassageIndex): the namespace's chunks and the query stems each holds.
    @param names (dict[int, dict[frozenset[str], str]]): the chunks to start from and the names in them by their stems.
    @param terms (set[str]): the query stems.
    @param scored (tuple[dict[int, float], dict[str, float], float]): what _indexed_scores returned for the index.
    @return (list[tuple[float, int, int, str]]): the best links, best first: the value, the chunk it starts from, the
        one it leads to, and the rarest name both hold.
    """
    rows, held = index
    scores, idf, avgdl = scored
    distinct = list(dict.fromkeys(name for found in names.values() for name in found))
    if not distinct:
        return []
    holding = dict(
        zip(distinct, await source.passage_holders(ns, [sorted(name) for name in distinct], _LINK_SHARED), strict=True)
    )
    best = max(scores.values(), default=0.0) or 1.0
    links: list[tuple[float, int, int, str]] = []
    for start, found in names.items():
        covered = {word for word, chunks in held.items() if start in chunks}
        rest = {t: weight * (_LINK_REPEAT if t in covered else 1) for t, weight in idf.items()}
        shared: dict[int, float] = {}
        rarest: dict[int, tuple[float, str]] = {}
        for name, text in found.items():
            both = holding[name] & rows.keys()
            if 2 <= len(both) <= _LINK_SHARED:
                rarity = _score_log(1 + len(rows) / len(both)) / _score_log(1 + len(rows) / 2)
                for other in both - {start}:
                    had = shared.get(other, 0.0)
                    shared[other] = max(had, rarity) + 0.15 * min(had, rarity)
                    if other not in rarest or rarity > rarest[other][0]:
                        rarest[other] = rarity, text
        for other, weight in shared.items():
            counts = {word: n for word, (_, n) in _words_in(held, other).items()}
            own = _bm25_counts(terms, rest, (rows[other].length, counts), avgdl, _PASSAGE_BM25) / best
            value = _LINK_START * scores.get(start, 0.0) / best + _LINK_STEP * (own + _LINK_WEIGHT * weight)
            links.append((round(value, _SCORE_DIGITS), start, other, rarest[other][1]))
    links.sort(key=lambda link: (-link[0], rows[link[1]].id, rows[link[2]].id))
    return links[:_LINK_PATHS]


async def _choose_passages(
    graph: SelfGraph,
    ns: str,
    query: str,
    query_tokens: set[str],
    as_of: AsOf | None,
    chunks: dict[str, dict],
    sources: Collection[str] | None,
    versions_of: dict[str, dict | None],
    pick: Callable[..., Awaitable[dict[str, str]]],
    target: list[float] | None = None,
    near: dict[str, float] | None = None,
    weights: dict[str, float] | None = None,
) -> dict[str, str]:
    """Choose the source passages to quote: the best for the query and those a name links to them.

    The best _LINK_KEEP stay first. After them, _LINK_TURNS passages that share a rare name with one of the best take
    turns with one of the next best, and a source already quoted gets another only after every other chosen source has
    one. With target, those after the best _LINK_KEEP are ordered by that order and by their similarity to the query
    together. Superseded passages come after all of these.

    @param graph (SelfGraph): the open graph to read.
    @param ns (str): the namespace to read.
    @param query (str): the query.
    @param query_tokens (set[str]): the content tokens from the query.
    @param as_of (AsOf | None): the point in time read, or None for now.
    @param chunks (dict[str, dict]): filled with each chunk read, by id, so _attach_sources reads them once.
    @param sources (Collection[str] | None): quote only the versions of these sources, or None for all.
    @param versions_of (dict[str, dict | None]): the source versions already read by id, filled with the ones read here.
    @param pick (Callable[..., Awaitable[dict[str, str]]]): _current_first, which keeps the best passages from the
        copies of each and reads on down the ranking when too few of them are current. A passage's copies come before
        those of the same text under another section, which stand in for a superseded one.
    @param target (list[float] | None): empty when embeddings help to choose, filled with the query's vector when there
        are passages to score, else None.
    @param near (dict[str, float] | None): filled with the similarity of each passage scored to target, by chunk id.
    @param weights (dict[str, float] | None): filled with each query stem's weight, so _assemble can cut passages.
    @return (dict[str, str]): passage texts and their chunk ids, in the order to quote them.
    """
    terms = _stems(query_tokens)
    if not terms:
        return {}
    pairs = _query_pairs(query, terms)
    source, index = await _passage_source(graph, ns, terms, as_of, sources)
    rows = index[0]
    scored = await _indexed_scores(source, index, terms, pairs, lambda row: row.identity, k=_PASSAGE_POOL)
    if weights is not None:
        weights.update(scored[1])
    order = _best_sections(index, scored[0], _PASSAGE_POOL, "body")
    starts = order[:_LINK_FROM]
    chunks.update(await _ops._nodes_by_id(graph.store, ns, L_CHUNK, [rows[no].id for no in starts]))
    names = {no: _names_in(chunks[rows[no].id].get("text") or "", terms) for no in starts if rows[no].id in chunks}
    links = await _links(source, ns, index, names, terms, scored)
    linked = list(dict.fromkeys(no for _, start, other, _ in links for no in (start, other)))
    kept = {rows[no].body: no for no in order[:_LINK_KEEP]}
    for i in range(max(len(linked), len(order))):
        for no in (*linked[_LINK_TURNS * i : _LINK_TURNS * (i + 1)], *order[i : i + 1]):
            kept.setdefault(rows[no].body, no)
    order = list(kept.values())

    async def score(nos: Iterable[int]) -> None:
        rest = [no for no in nos if no not in scored[0]]
        scored[0].update(await _score_rows(source, index, terms, pairs, scored[1:], rest))

    async def copies_of(nos: Collection[int]) -> dict[int, list[str]]:
        groups = _groups(nos, _corpus(rows, lambda row: row.identity).twins)
        await score(no for group in groups if len(group) > 1 for no in group)
        best: dict[bytes, list[str]] = {}
        own: dict[bytes, list[str]] = {}
        for group in groups:
            same = [rows[no] for no in group]
            ranked = heapq.nsmallest(_PASSAGE_POOL, same, key=lambda row: (-scored[0].get(row.no, 0.0), row.id))
            best[same[0].body] = [row.id for row in ranked]
            for row in same:
                own.setdefault(row.quoted, []).append(row.id)
        return {no: list(dict.fromkeys([*sorted(own[rows[no].quoted]), *best[rows[no].body]])) for no in nos}

    async def more() -> list[list[tuple[str, str]]]:
        quoted, seen = {rows[no].quoted for no in kept.values()}, set(kept)
        fresh: list[int] = []
        repeats: list[int] = []
        await score(dict.fromkeys(no for found in index[1].values() for no in found))
        for no in _best_sections(index, scored[0], len(rows), "quoted"):
            if rows[no].quoted not in quoted:
                (repeats if rows[no].body in seen else fresh).append(no)
                seen.add(rows[no].body)
        return [[(cid, cid) for cid in cids] for cids in (await copies_of([*fresh, *repeats])).values()]

    copies = await copies_of(kept.values())
    if target is not None and near is not None:
        unread = [rows[no].id for no in order if rows[no].id not in chunks]
        chunks.update(await _ops._nodes_by_id(graph.store, ns, L_CHUNK, unread))
        order = [no for no in order if rows[no].id in chunks]
        if order:
            target[:] = (await _embed(graph._rerank_embedder, [query]))[0]
        scores = await _similarities(graph, target, [_passage_text(chunks[rows[no].id]) for no in order])
        near.update((rows[no].id, score) for no, score in zip(order, scores, strict=True))
        order = [*order[:_LINK_KEEP], *_blend(order[_LINK_KEEP:], scores[_LINK_KEEP:])]
    order = await _spread_sources(graph, ns, rows, order, versions_of)
    chosen = list(await pick([[(cid, cid) for cid in copies[no]] for no in order], more=more))
    chunks.update(await _ops._nodes_by_id(graph.store, ns, L_CHUNK, [cid for cid in chosen if cid not in chunks]))
    if target and near is not None:
        same = {_passage_text(chunks[cid]): score for cid, score in near.items()}
        texts_of = {cid: _passage_text(chunks[cid]) for cid in chosen if cid in chunks}
        near.update((cid, same[text]) for cid, text in texts_of.items() if text in same)
        unscored = [cid for cid in texts_of if cid not in near]
        scores = await _similarities(graph, target, [texts_of[cid] for cid in unscored])
        near.update(zip(unscored, scores, strict=True))
    found = [(cid, chunks[cid]) for cid in chosen if cid in chunks]
    return {_passage_text(chunk): cid for cid, chunk in found}


def _passage_text(chunk: Mapping[str, Any]) -> str:
    """Render a stored chunk as the passage text to quote.

    @param chunk (Mapping[str, Any]): the chunk node.
    @return (str): its text, under its section.
    """
    return _quoted(chunk.get("section") or "", chunk["text"].strip())


def _blend(order: list[int], scores: list[float]) -> list[int]:
    """Order passages by their given rank and their rank by similarity together, with reciprocal rank fusion.

    @param order (list[int]): the passages, best first.
    @param scores (list[float]): the similarity of each to the query.
    @return (list[int]): the passages, best first, ties in their given order.
    """
    nearest = sorted(range(len(order)), key=lambda i: -scores[i])
    fused = [1 / (_MEANING_RRF + i + 1) for i in range(len(order))]
    for rank, i in enumerate(nearest):
        fused[i] += 1 / (_MEANING_RRF + rank + 1)
    return [order[i] for i in sorted(range(len(order)), key=lambda i: -round(fused[i], _SCORE_DIGITS))]


def _cut_passage(chunk: Mapping[str, Any], weights: Mapping[str, float]) -> tuple[str, int, int] | None:
    """Cut a passage to the run of whole sentences that holds the most query weight in _CUT_TOKENS, the first such run.

    A line break ends a sentence, unless a line of 40 characters or more goes on with a lowercase letter, a bracket, or
    inline code. Only a run that starts at a sentence with a query word can weigh the most, or one just before it that
    weighs the same, so the tokens of other sentences are not counted.

    @param chunk (Mapping[str, Any]): the stored chunk.
    @param weights (Mapping[str, float]): each query stem's weight, from _choose_passages.
    @return (tuple[str, int, int] | None): the cut passage under its section or its own title, and where the run
        starts and ends in the chunk's text, or None when the passage is short enough whole.
    """
    if context_tokens(_passage_text(chunk)) <= _CUT_TOKENS * 5 // 4:
        return None
    section, body = chunk.get("section") or "", chunk["text"].strip()
    title = body.find("\n") + 1 if not section and body.startswith("# ") else 0
    section = section or body[2:title].strip()
    ends = [*(m.end() for m in _SENTENCE_BREAK.finditer(body, title)), len(body)]
    spans = [(a, b) for a, b in zip([title, *ends], ends, strict=False) if body[a:b].strip()]
    lone, texts = _lone_terms(weights), [body[a:b] for a, b in spans]
    parts = [part for t in weights for part in stem_parts(t)]
    stems: list[set[str]] = []
    for text in texts:
        low, held = text.lower(), set()
        if not text.isascii() or any(part in low for part in parts):
            words = _stems(_tokens(_code_words(text)))
            held = (words & weights.keys()) | _lone_counts(lone, words, text, text).keys()
        stems.append(held)
    sizes: dict[int, int] = {}

    def reach(i: int) -> tuple[float, int]:
        """Weigh the run that starts at a sentence. @return (tuple[float, int]): its query weight and its end."""
        j, used, held = i, 0, set()
        while j < len(spans):
            if j not in sizes:
                sizes[j] = context_tokens(texts[j])
            if j > i and used + sizes[j] > _CUT_TOKENS:
                break
            used += sizes[j]
            held |= stems[j]
            j += 1
        return round(_sum(weights[t] for t in sorted(held)), _SCORE_DIGITS), j

    starts = [i for i, held in enumerate(stems) if held] or [0]
    runs = {i: reach(i) for i in starts}
    first = max(starts, key=lambda i: runs[i][0])
    best, last = runs[first]
    while first and not stems[first - 1] and (before := reach(first - 1))[0] == best:
        first, last = first - 1, before[1]
    run = body[spans[first][0] : spans[last - 1][1]]
    start = chunk["text"].index(body) + spans[first][0] + len(run) - len(run.lstrip())
    return _quoted(section, run.strip()), start, start + len(run.strip())


def _names_in(text: str, terms: set[str]) -> dict[frozenset[str], str]:
    """List the names in a passage that say more than the query.

    @param text (str): the passage.
    @param terms (set[str]): the query stems.
    @return (dict[frozenset[str], str]): the first _LINK_NAMES names by their stems, in text order, each as the
        passage first writes it.
    """
    from .extraction.basic import capitalized_names

    names: dict[frozenset[str], str] = {}
    for name in capitalized_names(text):
        names.setdefault(frozenset(_stems(_tokens(name))), name)
    return dict(islice(((stems, name) for stems, name in names.items() if not stems <= terms), _LINK_NAMES))


async def _raise_linked(
    graph: SelfGraph,
    ns: str,
    source: PassageSource,
    index: PassageIndex,
    search: tuple[set[str], Sequence[tuple[str, str]], list[int]],
    scored: tuple[dict[int, float], dict[str, float], float],
    parts: dict[int, ScoreParts],
) -> dict[int, SearchLink]:
    """Raise the score of the passages a name links to the best ones, never lowering any.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param source (PassageSource): what the index was read from.
    @param index (PassageIndex): the chunks and the query stems each holds.
    @param search (tuple[set[str], Sequence[tuple[str, str]], list[int]]): the query's stems, its adjacent stem pairs,
        and the best chunks, best first.
    @param scored (tuple[dict[int, float], dict[str, float], float]): what _indexed_scores returned; the scores of the
        linked chunks are added and raised here.
    @param parts (dict[int, ScoreParts]): the parts of each score, updated with them.
    @return (dict[int, SearchLink]): the link behind each raised score, by chunk number.
    """
    rows, (terms, pairs, starts), scores = index[0], search, scored[0]
    chunks = await _ops._nodes_by_id(graph.store, ns, L_CHUNK, [rows[no].id for no in starts])
    names = {no: _names_in(chunks[rows[no].id].get("text") or "", terms) for no in starts if rows[no].id in chunks}
    best = scores[starts[0]]
    found = await _links(source, ns, index, names, terms, scored)
    links = [link for link in found if rows[link[1]].body != rows[link[2]].body]
    twins = _corpus(rows, lambda row: row.identity).twins
    fresh = [group for group in _groups([link[2] for link in links], twins) if scores.keys().isdisjoint(group)]
    plain = await _score_rows(source, index, terms, pairs, scored[1:], [no for group in fresh for no in group], parts)
    for group in fresh:
        for no in [no for no in group if no in plain] or group:
            scores[no] = plain.get(no, 0.0)
            parts.setdefault(no, ScoreParts(words=0.0, substring=0.0, phrase=0.0, link=0.0))
    shown = {rows[no].body: no for no in _best_rows(index, scores, len(scores))}
    via: dict[int, SearchLink] = {}
    for value, start, other, name in links:
        no, score = shown[rows[other].body], round(_LINK_SCORE * best * value, _SCORE_DIGITS)
        if score > scores[no]:
            parts[no] = parts[no].model_copy(update={"link": round(score - scores[no], _SCORE_DIGITS)})
            scores[no], via[no] = score, SearchLink(id=rows[start].id, name=name)
    return via


async def _spread_sources(
    graph: SelfGraph,
    ns: str,
    rows: Mapping[int, PassageRow],
    order: list[int],
    versions_of: dict[str, dict | None],
) -> list[int]:
    """Keep the best _LINK_KEEP passages first, then put a source's first passage before any source's second.

    @param graph (SelfGraph): the open graph to read.
    @param ns (str): the namespace to read.
    @param rows (Mapping[int, PassageRow]): the namespace's chunks by number.
    @param order (list[int]): the chosen chunks, best first.
    @param versions_of (dict[str, dict | None]): the source versions already read by id, filled with the ones read here.
    @return (list[int]): all of them in the new order.
    """
    unread = list(dict.fromkeys(rows[no].version for no in order if rows[no].version not in versions_of))
    versions_of.update(await _ops._nodes_by_id(graph.store, ns, L_SOURCE_VERSION, unread))
    seen: set[str] = set()
    leading, repeated = [], []
    for i, no in enumerate(order):
        version = versions_of.get(rows[no].version)
        found = version["source_id"] if version else rows[no].version
        (repeated if i >= _LINK_KEEP and found in seen else leading).append(no)
        seen.add(found)
    return [*leading, *repeated]


async def _indexed_hits(
    graph: SelfGraph,
    ns: str,
    index: PassageIndex,
    query_tokens: set[str],
    k: int,
    pairs: Sequence[tuple[str, str]],
    explain: bool,
    linked: PassageSource | None = None,
) -> list[SearchHit]:
    """Rank the namespace's passages through a passage index, as _passage_hits does by reading every chunk.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param index (PassageIndex): the namespace's current chunks and the query stems each holds.
    @param query_tokens (set[str]): the query tokens.
    @param k (int): the most passages to keep.
    @param pairs (Sequence[tuple[str, str]]): the query's adjacent stem pairs, from _query_pairs, for the phrase bonus.
    @param explain (bool): give each hit the parts of its score.
    @param linked (PassageSource | None): what the index was read from, to raise the passages that names link to the
        best ones, or None to rank by the query alone.
    @return (list[SearchHit]): the best k passage hits, ties by chunk id.
    """
    rows, held = index
    parts: dict[int, ScoreParts] = {}
    source, terms = linked or cast(PassageSource, graph.store), _stems(query_tokens)
    wanted = k if linked is None else max(k, _LINK_KEEP)
    scored = await _indexed_scores(source, index, terms, pairs, lambda row: row.identity, parts, wanted)
    scores, via = scored[0], {}
    top = _best_rows(index, scores, k)
    if linked is not None and top:
        starts = _best_rows(index, scores, _LINK_KEEP)
        via = await _raise_linked(graph, ns, source, index, (terms, pairs, starts), scored, parts)
        top = _best_rows(index, scores, k)
    chunks = await _ops._nodes_by_id(graph.store, ns, L_CHUNK, [rows[no].id for no in top])
    versions = await _ops._nodes_by_id(
        graph.store, ns, L_SOURCE_VERSION, list(dict.fromkeys(rows[no].version for no in top))
    )
    hits = []
    for no in top:
        chunk, version = chunks.get(rows[no].id), versions.get(rows[no].version)
        if chunk is None or version is None:
            continue
        passage = SearchPassage(
            source_id=version["source_id"],
            source_version=rows[no].version,
            section=chunk.get("section") or "",
            text=chunk["text"].strip(),
        )
        matched = _matched(query_tokens, "", _words_in(held, no))
        hit = SearchHit(
            kind="passage", id=rows[no].id, score=scores[no], matched=matched, passage=passage, via=via.get(no)
        )
        hit.parts = parts[no] if explain else None
        hits.append(hit)
    return hits


def _quoted_stems(passage: str) -> set[str]:
    """Stem the content runs of a quoted passage once per process, kept by its text, so a later check reuses them.

    @param passage (str): the passage as _quoted renders it.
    @return (set[str]): the stems of its search tokens.
    """
    stems = _passage_stems.get(passage)
    if stems is None:
        stems = _stems(_token_list(passage))
        _remember(_passage_stems, passage, stems)
    return stems


def _quoted(section: str, text: str) -> str:
    """Render a chunk as retrieve quotes it, its section above its text.

    @param section (str): the chunk's section, or "".
    @param text (str): the chunk's stripped text.
    @return (str): the passage.
    """
    return f"[section: {section}]\n{text}" if section else text


async def _superseded_passages(
    graph: SelfGraph,
    ns: str,
    cids: list[str],
    as_of: AsOf | None,
    backing: dict[str, dict[str, set[str]]],
    retired: dict[str, bool],
    versions_of: dict[str, dict | None],
    held: dict[str, list[tuple[str, str, str]]],
) -> set[str]:
    """Pick the chunks that back at least one relation or preference and only ones no longer valid at a time.

    Evidence that names no chunk of its source version may come from any of them, so a fact it backs keeps every chunk
    out while valid, and counts against a chunk only when the version has no other. A decision is never superseded. One
    current fact clears a chunk, so its facts are judged a few at a time, more only while all of them are superseded.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param cids (list[str]): the chunk ids to judge.
    @param as_of (AsOf | None): the time of the read, or None for now.
    @param backing (dict[str, dict[str, set[str]]]): by source version, the facts each chunk id backs, those of evidence
        that names no chunk under the version id; filled with the versions read here.
    @param retired (dict[str, bool]): whether each relation or preference judged so far is no longer valid; filled with
        the ones judged here.
    @param versions_of (dict[str, dict | None]): the source versions already read by id, filled with the ones read here.
    @param held (dict[str, list[tuple[str, str, str]]]): chunk texts already read by version, filled with the ones read
        here.
    @return (set[str]): the superseded chunk ids.
    """
    version_of = {cid: cid.rpartition(":chunk:")[0] for cid in cids}
    versions = list(dict.fromkeys(version_of.values()))
    if unread := [sv for sv in versions if sv not in backing]:
        backing.update((sv, {}) for sv in unread)
        missing = [sv for sv in unread if sv not in versions_of]
        versions_of.update(await _ops._nodes_by_id(graph.store, ns, L_SOURCE_VERSION, missing))
        sources = sorted({v["source_id"] for sv in unread if (v := versions_of.get(sv)) is not None})
        any_of = {"source_id": sources, "source_version": unread}
        for row in await _paged(partial(graph.store.match_nodes, ns, L_EVIDENCE, any_of=any_of)):
            if lower(row["target_id"].partition(":")[0]) not in ("relation", "preference", "decision"):
                continue
            if as_of is not None and not _ops._known_by(from_iso(row.get("created_at")), as_of.known):
                continue
            sv, cid = row["source_version"], row.get("chunk_id") or ""
            backing[sv].setdefault(cid if cid.startswith(f"{sv}:chunk:") else sv, set()).add(row["target_id"])
    facts = {cid: sorted(backing[sv].get(cid, set()) | backing[sv].get(sv, set())) for cid, sv in version_of.items()}
    late = {cid: version_of[cid] for cid, ids in facts.items() if ids}
    size = 1
    while True:
        late = {
            cid: sv
            for cid, sv in late.items()
            if all(retired.get(f, not lower(f).startswith("decision:")) for f in facts[cid])
        }
        unknown = sorted({f for cid in late for f in [f for f in facts[cid] if f not in retired][:size]})
        if not unknown:
            break
        gone = await _ops.superseded_facts(graph.store, ns, unknown, as_of)
        retired.update((f, f in gone) for f in unknown)
        size *= 8
    unplaced = [sv for cid, sv in late.items() if cid not in backing[sv]]
    if missing := list(dict.fromkeys(sv for sv in unplaced if sv not in held)):
        held.update(await _chunk_texts(graph, ns, missing))
    return {cid for cid, sv in late.items() if cid in backing[sv] or len(held[sv]) == 1}


async def _current_first(
    passages: list[list[tuple[str, str]]],
    judge: Callable[[list[str]], Awaitable[set[str]]],
    judged: dict[str, bool],
    limit: int,
    more: Callable[[], Awaitable[list[list[tuple[str, str]]]]] | None = None,
) -> dict[str, str]:
    """Keep the best limit passages, taking superseded ones only into the room the others leave.

    @param passages (list[list[tuple[str, str]]]): the copies of each passage as text and chunk id, best first; a
        passage is superseded when every copy is, else its first copy that is not stands for it.
    @param judge (Callable[[list[str]], Awaitable[set[str]]]): picks the superseded ones among some chunk ids.
    @param judged (dict[str, bool]): whether each chunk id is superseded, filled with the ones judged here.
    @param limit (int): the most passages to keep.
    @param more (Callable[[], Awaitable[list[list[tuple[str, str]]]]] | None): gives the next
        passages when too few are current.
    @return (dict[str, str]): the passage texts kept and their chunk ids, the superseded ones last.
    """

    async def settle(cids: list[str]) -> None:
        if unknown := [cid for cid in cids if cid not in judged]:
            found = await judge(unknown)
            judged.update((cid, cid in found) for cid in unknown)

    kept: dict[str, str] = {}
    late: list[tuple[str, str]] = []
    start, size = 0, limit
    while len(kept) < limit and (start < len(passages) or more is not None):
        if start >= len(passages) and more is not None:
            passages, more = [*passages, *await more()], None
        page = passages[start : start + size]
        await settle([copies[0][1] for copies in page])
        await settle([cid for copies in page if judged[copies[0][1]] for _, cid in copies[1:]])
        for copies in page:
            current = next((copy for copy in copies if not judged[copy[1]]), None)
            if current is None:
                late.append(copies[0])
            else:
                kept.setdefault(*current)
        start, size = start + len(page), min(size * 4, _PAGE)
    return dict([*kept.items(), *late][:limit])


async def _collect_preferences(
    graph: SelfGraph, ns: str, entity_ids, valid: list[Preference] | None, as_of: AsOf | None = None
) -> list[Preference]:
    """Return the current preferences held by any of the retrieved entities.

    @param graph (SelfGraph): the open graph to read.
    @param ns (str): the namespace to search.
    @param entity_ids (Iterable[str]): the entity ids collected during traversal, in rank order.
    @param valid (list[Preference] | None): the preference versions valid at as_of to pick from, or None for now.
    @param as_of (AsOf | None): a default read's time, whose scheduled preferences are swapped in (see read_at).
    @return (list[Preference]): the preferences reached through those entities' profiles, grouped in that order.
    """
    order = {eid: i for i, eid in enumerate(entity_ids)}
    if not order:
        return []
    preferences = valid
    if preferences is None:
        profiles = [profile_id(eid) for eid in order]
        rows = await _ops._edges_into(graph.store, ns, L_PROFILE, None, "from_in", profiles, current_only=True)
        preferences = _ops.with_scheduled([_ops._preference_of(r) for r in rows], as_of, Preference)
    return sorted((p for p in preferences if p.subject_entity in order), key=lambda p: order[p.subject_entity])


def _display_name(e: Entity) -> str:
    """Name an entity in the context: by its name, or by its id when it is a placeholder, whose name no source gave.

    @param e (Entity): the entity.
    @return (str): the text the context shows for it.
    """
    return e.id if e.placeholder else e.name


async def _similarities(graph: SelfGraph, target: list[float], texts: list[str]) -> list[float]:
    """Score texts by cosine similarity to a query vector, embedding them in batches.

    @param graph (SelfGraph): the open graph, with its embedder.
    @param target (list[float]): the query's vector.
    @param texts (list[str]): the texts to score.
    @return (list[float]): one score per text, higher first.
    """
    vectors: list[list[float]] = []
    for start in range(0, len(texts), _EMBED_BATCH):
        vectors.extend(await _embed(graph._rerank_embedder, texts[start : start + _EMBED_BATCH]))
    return [_cosine(target, v) for v in vectors]


async def _rerank_scores(graph: SelfGraph, tier: str, query: str, texts: list[str]) -> list[float]:
    """Score texts by relevance to the query with a reranking tier.

    @param graph (SelfGraph): the open graph, with its embedder or reranker.
    @param tier (str): "lexical", "embeddings", or "custom".
    @param query (str): the query.
    @param texts (list[str]): the texts to score.
    @return (list[float]): one score per text, higher first.
    """
    if tier == "lexical":
        query_tokens = _search_tokens(_code_words(query))
        docs = [_token_list(_code_words(text)) for text in texts]
        idf, avgdl = _weights(_corpus_stats(query_tokens, docs))
        terms = _stems(query_tokens)
        scores = [_bm25(terms, idf, doc, avgdl) for doc in docs]
    elif tier == "embeddings":
        (target,) = await _embed(graph._rerank_embedder, [query])
        scores = await _similarities(graph, target, texts)
    else:
        scores = list(await graph._score_context(query, texts))
        if len(scores) != len(texts):
            raise ValidationError(f"reranker returned {len(scores)} scores for {len(texts)} records")
        if not all(isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) for x in scores):
            raise ValidationError("reranker scores must be finite numbers")
    return scores


def _late(record: ContextRecord) -> bool:
    """Report whether a record states something no longer current: a superseded passage or a reversed decision.

    @param record (ContextRecord): the record.
    @return (bool): True when it is marked superseded or reversed.
    """
    return "superseded" in record.labels or "reversed" in record.labels


def _hold_late(records: list[ContextRecord], nearness: Mapping[str, int]) -> list[ContextRecord]:
    """Move superseded passages behind the other passages, and reversed decisions behind the others equally near.

    @param records (list[ContextRecord]): the records in order.
    @param nearness (Mapping[str, int]): each decision's rank by its nearest entity.
    @return (list[ContextRecord]): the records, the rest in their given order.
    """
    groups = [r.kind if r.kind == "passage" else nearness.get(r.id) for r in records]
    last = {group: i for i, (r, group) in enumerate(zip(records, groups, strict=True)) if not _late(r)}

    def place(i: int) -> tuple[int, bool]:
        late = _late(records[i])
        return max(i, last.get(groups[i], i)) if late else i, late

    return [records[i] for i in sorted(range(len(records)), key=place)]


def _diversify(texts: list[str], scores: list[float], diversity: float, late: Sequence[bool]) -> list[int]:
    """Order texts by maximal marginal relevance, so one that repeats the words of a higher one moves down.

    @param texts (list[str]): the texts, best first.
    @param scores (list[float]): the relevance of each text, scaled to 0 to 1 over the list.
    @param diversity (float): the weight of word overlap against relevance, from 0 to 1.
    @param late (Sequence[bool]): the texts no longer current, which never move another one down.
    @return (list[int]): the positions, best first; those past the first _MAX_DIVERSE keep their given order.
    """
    words = [_stems(_tokens(_code_words(text))) for text in texts]
    halves = [score / 2 for score in scores]
    span = halves[0] - halves[-1] if halves else 0.0
    relevance = [(half - halves[-1]) / span if span else 1.0 for half in halves]
    overlap = [0.0] * len(texts)
    left = list(range(len(texts)))
    picked: list[int] = []
    while left and len(picked) < _MAX_DIVERSE:
        best = max(left, key=lambda i: (1 - diversity) * relevance[i] - diversity * overlap[i])
        left.remove(best)
        picked.append(best)
        for i in () if late[best] else left:
            shared = len(words[best] & words[i])
            if shared:
                overlap[i] = max(overlap[i], shared / (len(words[best]) + len(words[i]) - shared))
    return picked + left


async def _rerank(
    graph: SelfGraph,
    tier: str,
    diversity: float,
    query: str,
    untyped: Mapping[str, str],
    target: list[float] | None,
    near: Mapping[str, float],
    records: list[ContextRecord],
) -> list[ContextRecord]:
    """Reorder the passages among themselves and the graph records among themselves by relevance to the query.

    With target, _choose_passages already ordered the passages by similarity too, so they keep their order.

    @param graph (SelfGraph): the open graph, with its embedder or reranker.
    @param tier (str): "off" to score by the given order, "lexical", "embeddings", or "custom".
    @param diversity (float): the weight of word overlap between records, or 0 to order by relevance alone.
    @param query (str): the query, or the seed entities' names and aliases.
    @param untyped (Mapping[str, str]): each entity record's text without its type, which the lexical tier scores.
    @param target (list[float] | None): the query's vector when embeddings chose the passages, else empty or None.
    @param near (Mapping[str, float]): with target, each passage's similarity to it, by chunk id.
    @param records (list[ContextRecord]): the candidate context records, passages first.
    @return (list[ContextRecord]): the records, passages still first, best first, ties in their given order, each
        carrying its score when a tier ran. A passage that repeats the text of an earlier one under another section
        comes after the other passages.
    """
    if tier == "off":
        scores = [float(-i) for i in range(len(records))]
    else:
        texts = [untyped.get(r.id, r.text) if tier == "lexical" and r.kind == "entity" else r.text for r in records]
        if not target:
            scores = await _rerank_scores(graph, tier, query, texts)
        else:
            facts = [record.text for record in records if record.kind != "passage"]
            scores = [near[r.id] for r in records if r.kind == "passage"]
            scores += await _similarities(graph, target, facts)
        for record, score in zip(records, scores, strict=True):
            record.score = float(score)
        if target:
            scores = [float(-i) if r.kind == "passage" else scores[i] for i, r in enumerate(records)]
    order = sorted(range(len(records)), key=lambda i: (records[i].kind != "passage", -scores[i]))
    if diversity:
        split = sum(record.kind == "passage" for record in records)
        groups = (order[:split], order[split:])
        order = [
            group[i]
            for group in groups
            for i in _diversify(
                [records[j].text for j in group],
                [scores[j] for j in group],
                diversity,
                [_late(records[j]) for j in group],
            )
        ]
    first: dict[str, int] = {}
    for i in order:
        first.setdefault(_SECTION_LINE.sub("", records[i].text) if records[i].kind == "passage" else records[i].id, i)
    leading = set(first.values())
    order.sort(key=lambda i: (records[i].kind != "passage", records[i].kind == "passage" and i not in leading))
    return [records[i] for i in order]


def _decision_line(d: DecisionTrace, names: Mapping[str, str]) -> str:
    """Render a decision as its context line.

    @param d (DecisionTrace): the decision.
    @param names (Mapping[str, str]): the display name of each entity id.
    @return (str): the line.
    """
    parts = [f"Decision: {d.title}"]
    if d.summary:
        parts.append(f"summary {d.summary}")
    if d.outcome_entity:
        parts.append(f"outcome {names.get(d.outcome_entity, d.outcome_entity)}")
    if passed := [names.get(a, a) for a in d.alternative_entities if a != d.outcome_entity]:
        parts.append("alternatives " + ", ".join(passed))
    if d.rationale:
        parts.append(f"rationale {d.rationale}")
    return "; ".join(parts)


def _passage_cap(facts: list[ContextRecord], number: int | None, budget_tokens: int, read: set[str]) -> int:
    """Work out the tokens passages may take: their share, and what the facts do not need of the rest.

    Each fact is counted with a separator and the highest citation number, so it never needs more than is kept for it.
    With a rerank the entity lines are counted too, because it can move one ahead of a fact.

    @param facts (list[ContextRecord]): the graph records to keep space for.
    @param number (int | None): the highest citation number a fact can get, or None when records are not numbered.
    @param budget_tokens (int): the context's token budget.
    @param read (set[str]): filled with the ids of the records counted.
    @return (int): the most tokens for passages.
    """
    share = budget_tokens - budget_tokens * _PASSAGE_BUDGET_PERCENT // 100
    wanted = 0
    for fact in facts:
        if wanted >= share:
            break
        read.add(fact.id)
        line = prompt_line(fact, number)
        wanted += max(context_tokens(line) + 1, context_tokens(line + "\n"))
    return budget_tokens - min(share, wanted)


def _shorten(record: ContextRecord, weights: Mapping[str, float], chunks: dict[str, dict]) -> None:
    """Cut a passage record in place with _cut_passage and move its chunk's offsets to the text it still quotes.

    A chunk that continues a split table repeats the header row before its own text, which its offsets leave out.

    @param record (ContextRecord): the passage.
    @param weights (Mapping[str, float]): each query stem's weight.
    @param chunks (dict[str, dict]): the chunks read, by id; the cut one is replaced by a copy with its new offsets.
    @return (None): nothing.
    """
    chunk = chunks[record.id]
    found = _cut_passage(chunk, weights)
    if found is None:
        return
    record.text, *cut = found
    start, end = _offset(chunk.get("start_offset")), _offset(chunk.get("end_offset"))
    if start is not None and end is not None:
        base = end - len(chunk["text"])
        start, end = (max(start, base + at) for at in cut)
    chunks[record.id] = {**chunk, "start_offset": start, "end_offset": end}


async def _assemble(
    passages: dict[str, str],
    entities,
    relations,
    preferences,
    decisions,
    names: dict[str, str],
    dist: dict[str, int],
    budget_tokens: int,
    hubs: Collection[str] = (),
    start: int = 0,
    rerank: Callable[[list[ContextRecord]], Awaitable[list[ContextRecord]]] | None = None,
    seed_ids: Sequence[str] = (),
    conflicted: Collection[str] = (),
    unsourced: Collection[str] = (),
    terms: frozenset[str] = frozenset(),
    late: Collection[str] = (),
    superseded: Collection[str] = (),
    passages_only: bool = False,
    spare: set[str] | None = None,
    weights: Mapping[str, float] | None = None,
    chunks: dict[str, dict] | None = None,
    read: set[str] | None = None,
) -> tuple[str, list[ContextRecord]]:
    """Select ordered context records under the prompt token budget.

    @param passages (dict[str, str]): source passage texts and their chunk ids, most relevant first.
    @param entities (list[Entity]): the collected entities.
    @param relations (list[Relation]): the collected relations.
    @param preferences (list[Preference]): the collected preferences.
    @param decisions (list[DecisionTrace]): the collected decision traces.
    @param names (dict[str, str]): display name for every entity id the context mentions.
    @param dist (dict[str, int]): each entity's closeness rank to the query, lower first (hops, or PageRank rank).
    @param budget_tokens (int): the maximum estimated tokens to emit; the first line that does not fit ends the
        context, and a first line that does not fit is cut to the budget.
    @param hubs (Collection[str]): non-seed hub entity ids to mark on relations.
    @param start (int): the first citation number, or 0 to leave the records unnumbered.
    @param rerank (Callable | None): reorders the records before the budget and numbering.
    @param seed_ids (Sequence[str]): the seed entity ids, best first; they break ties between equally close relations.
    @param conflicted (Collection[str]): the relation ids at an endpoint over a schema max_count, and the preference
        ids whose subject and key hold another value with the same stance, to mark; marked preferences of a subject
        come first, newest first, and show when they took effect.
    @param unsourced (Collection[str]): the relation, preference, and decision ids with no evidence, to mark and to
        put after the records they tie with.
    @param terms (frozenset[str]): the query's stems; relations whose type they name come before the newer
        relations they tie with.
    @param late (Collection[str]): the entity ids only weak seeds reach; the relations that touch one, its
        preferences, and the decisions that name no other reached entity come after the others of all three kinds.
    @param superseded (Collection[str]): the chunk ids of the passages to mark superseded.
    @param passages_only (bool): number only the passages, from start, and leave the graph records unnumbered.
    @param spare (set[str] | None): filled with the ids of the graph records that leave their space to passages, for
        fit_context.
    @param weights (Mapping[str, float] | None): each query stem's weight; with it, passages after the first
        _WHOLE_PERCENT of the budget are cut by _cut_passage, so more sources fit.
    @param chunks (dict[str, dict] | None): the chunks read, by id; a cut one gets the offsets of what is quoted.
    @param read (set[str] | None): filled with the ids of the records that decided what fits.
    @return (tuple[str, list[ContextRecord]]): the budgeted prompt and its complete records.
    """
    lines: list[str] = []
    selected: list[ContextRecord] = []
    first: list[str] = []
    used = 0
    rounding = 0
    boundary = 0
    full = False
    cited = 0

    def add(record: ContextRecord, cap: int) -> bool:
        nonlocal used, full, rounding, boundary, cited
        n = start + cited if start and (record.kind == "passage" or not passages_only) else None
        line = prompt_line(record, n)
        if not first:
            first.append(line)
            rounding = context_tokens("")
        if full:
            return False
        plain = context_tokens(line)
        cost = plain + boundary
        if used + cost > cap:
            full = record.kind != "passage"
            return False
        lines.append(line)
        record.n = n
        selected.append(record)
        cited += n is not None
        used += cost
        delta = context_tokens(line + "\n") - plain
        boundary = max(rounding, delta) if rounding else delta
        return True

    records = [
        ContextRecord(kind="passage", id=cid, text=text, labels=["superseded"] if cid in superseded else [])
        for text, cid in passages.items()
    ]
    last: list[ContextRecord] = []
    bare: list[ContextRecord] = []

    far = len(dist) + 1
    seed_rank = {eid: i for i, eid in enumerate(seed_ids)}
    unseeded = len(seed_rank)

    def rel_rank(r: Relation) -> tuple[int, int, int, bool, bool, bool, float]:
        a, b = dist.get(r.from_entity, far), dist.get(r.to_entity, far)
        seed = min(seed_rank.get(r.from_entity, unseeded), seed_rank.get(r.to_entity, unseeded))
        unnamed = not _named(r.type, terms)
        return min(a, b), max(a, b), seed, r.certified_at is None, r.id in unsourced, unnamed, -r.created_at.timestamp()

    ordered = sorted(relations, key=rel_rank)
    for r in ordered:
        line = f"{names.get(r.from_entity, r.from_entity)} -[{r.type}]-> {names.get(r.to_entity, r.to_entity)}"
        props = _format_props(r.properties)
        if props:
            line += f" {props}"
        labels: list[ContextLabel] = []
        if r.certified_at is not None:
            labels.append("certified")
        if r.id in conflicted:
            labels.append("conflict")
        if r.id in unsourced:
            labels.append("unsourced")
        if r.from_entity in hubs or r.to_entity in hubs:
            labels.append("via_hub")
        group = last if r.from_entity in late or r.to_entity in late else records
        if r.type == _BARE_RELATION and not props and not {"certified", "conflict"} & set(labels):
            group = bare
        group.append(ContextRecord(kind="relation", id=r.id, text=line, labels=labels))

    def pref_rank(p: Preference) -> tuple[int, bool, float, bool]:
        marked = p.id in conflicted
        return (
            dist.get(p.subject_entity, far),
            not marked,
            -_ops.effective_time(p).timestamp() if marked else 0.0,
            p.id in unsourced,
        )

    for p in sorted(preferences, key=pref_rank):
        verb = preference_edge_type(p.stance).lower()
        subject = names.get(p.subject_entity, p.subject_entity)
        value = names.get(p.value_entity, p.value_entity)
        since = (
            f", since {_ops.effective_time(p).astimezone(timezone.utc).date().isoformat()}"
            if p.id in conflicted
            else ""
        )
        about = f", about {names[p.about_entity]}" if p.about_entity in names else ""
        line = f"{subject} {verb} {value} ({p.key}{about}{since})"
        if p.strength is not None:
            line += f" [strength {p.strength}]"
        (last if p.subject_entity in late else records).append(
            ContextRecord(
                kind="preference",
                id=p.id,
                text=line,
                labels=[*(["conflict"] if p.id in conflicted else []), *(["unsourced"] if p.id in unsourced else [])],
            )
        )

    for d in sorted(decisions, key=lambda d: (_nearest(d, dist), d.id in unsourced)):
        labels = ["reversed"] if d.status == "reversed" else []
        if d.id in unsourced:
            labels.append("unsourced")
        reached = [eid for eid in _decision_refs(d) if eid in dist]
        group = last if reached and all(eid in late for eid in reached) else records
        group.append(ContextRecord(kind="decision", id=d.id, text=_decision_line(d, names), labels=labels))

    entities = sorted((e for e in entities if not e.placeholder), key=lambda e: dist.get(e.id, far))
    nodes = [ContextRecord(kind="entity", id=e.id, text=_entity_line(e)) for e in entities]
    best = seed_ids[0] if seed_ids else None
    told = {e.id for e, r in zip(entities, nodes, strict=True) if r.text != f"{e.name} [{e.type}]"}
    lead = [r for r in nodes if r.id == best and r.id in told]
    facts = [*lead, *records[len(passages) :], *last, *(r for r in nodes if r.id != best and r.id in told)]
    rest = [r for r in nodes if r.id not in told]
    keep = facts if rerank is None else [*facts, *rest]
    if spare is not None:
        spare.update(r.id for r in (bare if rerank is not None else [*bare, *rest]))
    number = start + len(passages) + len(keep) - 1 if start and not passages_only else None
    read = set() if read is None else read
    passage_cap = _passage_cap(keep, number, budget_tokens, read)
    records = [*records[: len(passages)], *facts, *bare, *rest]
    if rerank is not None and records:
        loose = {r.id for r in bare}
        records = sorted(await rerank(records), key=lambda r: r.kind == "relation" and r.id in loose)
    records = _hold_late(records, {d.id: _nearest(d, dist) for d in decisions})
    cut = False
    for record in records:
        read.add(record.id)
        if record.kind == "passage":
            if not cut and weights and chunks and used >= budget_tokens * _WHOLE_PERCENT // 100:
                _shorten(record, weights, chunks)
            cut = cut or not add(record, passage_cap)
        elif not add(record, budget_tokens):
            break

    prompt = "\n".join(lines) if lines or not first else _truncate(first[0], budget_tokens)
    return prompt, selected


async def _evidence_sources(
    graph: SelfGraph,
    ns: str,
    ids: list[str],
    as_of: AsOf | None,
    read: tuple[dict[str, list[dict]], dict[str, dict | None]] | None = None,
) -> dict[str, set[str]]:
    """Map each id to the sources of its evidence quotable at as_of and recorded by its known time.

    @param graph (SelfGraph): the open graph to read.
    @param ns (str): the namespace to read.
    @param ids (list[str]): the entity, relation, preference, and decision ids.
    @param as_of (AsOf | None): the point in time read, or None for now.
    @param read (tuple[dict[str, list[dict]], dict[str, dict | None]] | None): the evidence records and source
        versions this read already holds (see _collect_passages); only the rest are read.
    @return (dict[str, set[str]]): the source ids of each id that has such evidence.
    """
    rows_of, versions_of = read if read is not None else ({}, {})
    unread = [i for i in ids if i not in rows_of]
    listed = getattr(graph.store, "evidence_sources", None)
    if listed is not None and as_of is None and unread and len(unread) == len(ids):
        marks = [record.source_version for record in (_ops.HAND, _ops.ENDED, _ops.KEPT, _ops.EDITED)]
        return await listed(ns, unread, marks)
    rows = [row for i in ids if i in rows_of for row in rows_of[i]]
    rows += await _ops._nodes_where(graph.store, ns, L_EVIDENCE, "target_id", unread) if unread else []
    rows = [row for row in rows if not _ops.is_hand(row)]
    wanted = _ops._dedup_list(row["source_version"] for row in rows)
    versions = {sv: v for sv in wanted if (v := versions_of.get(sv)) is not None}
    versions.update(
        await _ops._nodes_by_id(graph.store, ns, L_SOURCE_VERSION, [sv for sv in wanted if sv not in versions_of])
    )
    sources: dict[str, set[str]] = {}
    for row in rows:
        if _counts(row, versions.get(row["source_version"]), as_of):
            sources.setdefault(row["target_id"], set()).add(row["source_id"])
    return sources


def _counts(row: dict, version: dict | None, as_of: AsOf | None) -> bool:
    """Report whether an evidence record counts at as_of: its source version is quotable or gone, and it was known.

    @param row (dict): the evidence record.
    @param version (dict | None): its stored source version, or None when it is gone.
    @param as_of (AsOf | None): the point in time read, or None for now.
    @return (bool): True when it counts.
    """
    return (version is None or _quotable(version, as_of)) and (
        as_of is None or _ops._known_by(from_iso(row.get("created_at")), as_of.known)
    )


async def _attach_sources(
    graph: SelfGraph,
    ns: str,
    records: list[ContextRecord],
    sources: Mapping[str, Collection[str]],
    read: tuple[dict[str, list[dict]], dict[str, dict | None]] | None = None,
    chunks: Mapping[str, dict] | None = None,
) -> None:
    """Set each record's sources: a passage's source, version, its metadata, and the chunk's offsets in the source text,
    else the sources of its evidence.

    @param graph (SelfGraph): the open graph to read.
    @param ns (str): the namespace to read.
    @param records (list[ContextRecord]): the admitted records, updated in place.
    @param sources (Mapping[str, Collection[str]]): the source ids of each fact with evidence, from _evidence_sources.
    @param read (tuple[dict[str, list[dict]], dict[str, dict | None]] | None): the source versions this read already
        holds (see _collect_passages); only the rest are read.
    @param chunks (Mapping[str, dict] | None): the chunks this read already holds, by id; only the rest are read.
    @return (None): the records carry source_id, source_version, and source_ids, and passages metadata and offsets.
    """
    versions_of = read[1] if read is not None else {}
    passages = [r.id for r in records if r.kind == "passage"]
    chunked = _ops._dedup_list(cid.rpartition(":chunk:")[0] for cid in passages)
    versions = {sv: v for sv in chunked if (v := versions_of.get(sv)) is not None}
    versions.update(
        await _ops._nodes_by_id(graph.store, ns, L_SOURCE_VERSION, [sv for sv in chunked if sv not in versions_of])
    )
    placed = dict(chunks or {})
    placed.update(await _ops._nodes_by_id(graph.store, ns, L_CHUNK, [cid for cid in passages if cid not in placed]))
    for record in records:
        if record.kind == "passage":
            record.source_version = record.id.rpartition(":chunk:")[0]
            version = versions.get(record.source_version)
            record.source_ids = [version["source_id"]] if version else []
            chunk = placed.get(record.id, {})
            record.metadata = _passage_metadata(version)
            record.start_offset, record.end_offset = (
                _offset(chunk.get("start_offset")),
                _offset(chunk.get("end_offset")),
            )
        else:
            record.source_ids = sorted(sources.get(record.id, ()))
        record.source_id = record.source_ids[0] if record.source_ids else None


def _passage_metadata(version: dict | None) -> dict | None:
    """Read a passage's source version metadata, None when it is not stored.

    @param version (dict | None): the stored source version, or None when it is gone.
    @return (dict | None): the metadata.
    """
    try:
        return _stored_json(version, "metadata_json", {}, dict) if version else None
    except StoreError:
        return None


def _offset(value: object) -> int | None:
    """Read a stored offset, None when it is not a whole number.

    @param value (object): the stored value.
    @return (int | None): the offset.
    """
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _truncate(text: str, budget: int) -> str:
    """Cut text to its longest prefix, in characters, whose token count fits the budget.

    @param text (str): the text to cut.
    @param budget (int): the token budget.
    @return (str): the longest fitting prefix.
    """
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if context_tokens(text[:mid]) <= budget:
            lo = mid
        else:
            hi = mid - 1
    return text[:lo]


def first_number(numbered: bool | float) -> int:
    """Read retrieve's numbered option as the number of the first context record.

    @param numbered (bool | float): True to number from 1, False for no numbers, or a whole number to start from.
    @return (int): the first number, or 0 for no numbering.
    """
    if isinstance(numbered, bool):
        return int(numbered)
    _ops._require_int("numbered", numbered)
    first = int(numbered)
    if first < 1:
        raise ValidationError(f"numbered must be >= 1, got {first}", field="numbered")
    return first


async def _id_seeds(
    graph: SelfGraph, ns: str, entity_ids: list[str], asked: AsOf | None, valid: list[Preference] | None
) -> list[tuple[Entity, float]]:
    """Read the entities a retrieve starts from by id, each a seed at full score.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param entity_ids (list[str]): the canonical entity ids, in the order to keep them.
    @param asked (AsOf | None): the requested time, or None for a default read.
    @param valid (list[Preference] | None): the preference versions valid at asked.
    @return (list[tuple[Entity, float]]): visible entities at score 1.0; raises NotFoundError for the first missing id.
    """
    known: dict[str, Entity] = {}
    await _load(graph, ns, known, entity_ids)
    for eid in entity_ids:
        if eid not in known:
            raise await _ops.missing_entity(graph.store, ns, eid)
    if asked is not None:
        visible = await _visible_at(graph, ns, known.values(), asked, valid or [])
        entity_ids = [eid for eid in entity_ids if eid in visible]
    return [(known[eid], 1.0) for eid in entity_ids]


def _type_keep(graph: SelfGraph, types: list[str] | None) -> _seedscan.TypeKeep | None:
    """Build the filter that accepts entities of some types, as search and retrieve take them.

    @param graph (SelfGraph): the open graph, for its schema.
    @param types (list[str] | None): the entity types; a schema alias matches its type, and a type its subtypes.
    @return (TypeKeep | None): the filter, or None to keep every type.
    """
    if types is None:
        return None
    key = partial(_ops.entity_type_key, canonical=partial(canonical_entity_type, schema=graph.schema))
    spelled = (s for t in types for s in entity_type_spellings(_ops._clean_text(t), graph.schema))
    return _seedscan.TypeKeep(key, {key(s) for s in spelled})


def _keep(typed: Callable[[Entity], bool] | None, sourced: set[str] | None) -> Callable[[Entity], bool] | None:
    """Join a type filter and a set of ids with evidence from some sources into one seeding filter.

    @param typed (Callable[[Entity], bool] | None): the type filter, or None.
    @param sourced (set[str] | None): the ids to accept, or None for all.
    @return (Callable[[Entity], bool] | None): the filter, or None when neither is set.
    """
    if sourced is None:
        return typed
    return lambda e: e.id in sourced and (typed is None or typed(e))


def _kept(
    entities: list[Entity],
    relations: list[Relation],
    preferences: list[Preference],
    decisions: list[DecisionTrace],
    pinned: Collection[str],
    typed: Callable[[Entity], bool] | None,
    sourced: Collection[str] | None,
) -> tuple[list[Entity], list[Relation], list[Preference], list[DecisionTrace]]:
    """Apply retrieve's type and source filters to what the walk collected.

    @param entities (list[Entity]): the collected entities.
    @param relations (list[Relation]): the collected relations.
    @param preferences (list[Preference]): the collected preferences.
    @param decisions (list[DecisionTrace]): the collected decisions.
    @param pinned (Collection[str]): the entity_ids, always kept.
    @param typed (Callable[[Entity], bool] | None): the type filter, or None for all types.
    @param sourced (Collection[str] | None): the ids with evidence from the kept sources, or None for all.
    @return (tuple): the entities of a kept type with evidence or named by a kept fact, the relations among them and
        the preferences of them with evidence, and the decisions with evidence.
    """
    allowed = {e.id for e in entities if e.id in pinned or typed is None or typed(e)}

    def has(x: Entity | Relation | Preference | DecisionTrace) -> bool:
        return sourced is None or x.id in sourced

    relations = [r for r in relations if has(r) and r.from_entity in allowed and r.to_entity in allowed]
    preferences = [p for p in preferences if has(p) and p.subject_entity in allowed]
    decisions = [d for d in decisions if has(d)]
    named = {x for r in relations for x in (r.from_entity, r.to_entity)}
    named.update(x for p in preferences for x in (p.subject_entity, p.value_entity, p.about_entity) if x)
    named.update(x for d in decisions for x in _decision_refs(d))
    entities = [e for e in entities if e.id in allowed and (e.id in pinned or e.id in named or has(e))]
    return entities, relations, preferences, decisions


async def _sourced(graph: SelfGraph, ns: str, source_ids: list[str], as_of: AsOf | None) -> set[str]:
    """Read the ids of the entities and facts with evidence from some sources, as _evidence_sources counts it.

    @param graph (SelfGraph): the open graph to read.
    @param ns (str): the namespace to read.
    @param source_ids (list[str]): the source ids.
    @param as_of (AsOf | None): the point in time read, or None for now.
    @return (set[str]): the target ids of that evidence.
    """
    rows = await _ops._nodes_where(graph.store, ns, L_EVIDENCE, "source_id", source_ids)
    versions = await _ops._nodes_by_id(
        graph.store, ns, L_SOURCE_VERSION, _ops._dedup_list(r["source_version"] for r in rows)
    )
    return {r["target_id"] for r in rows if _counts(r, versions.get(r["source_version"]), as_of)}


async def _empty_reason(store, ns: str, fallback: str) -> str:
    """Explain empty reads. @param ns (str): namespace. @param fallback (str): reason. @return (str): reason."""
    if getattr(store, "seed_candidates", None) is not None:
        return fallback
    counts = await asyncio.gather(*(store.match_nodes(ns, label, limit=1) for label in (L_ENTITY, L_SOURCE, L_TRACE)))
    return fallback if any(counts) else "empty_graph"


def _searchable(query: str) -> bool:
    """Whether a query holds a word or a symbol name to search for, not only stopwords, question words, and punctuation.

    @param query (str): the query.
    @return (bool): True when it has a search token that is not a question word, or matches a name exactly.
    """
    named = "".join(_short_tokens(query) - _STOPWORDS - _FILLER)
    return bool(_search_tokens(_code_words(query)) - _FILLER) or any(
        unicodedata.category(c) not in ("Cc", "Cf") and unicodedata.category(c)[0] not in "PZ" for c in named
    )


async def _unseeded(graph: SelfGraph, ns: str, query: str, seeds: str, as_of: AsOf | None) -> str:
    """Say why a query found nothing: it has no searchable word, it matches only what was stored after as_of, or none.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace.
    @param query (str): the query.
    @param seeds (str): the seeding tier that ran.
    @param as_of (AsOf | None): the time the read was made at, or None for now.
    @return (str): "no_terms", "stored_later", or "no_seeds_matched".
    """
    if as_of is not None:
        words = _search_tokens(_code_words(query))
        if (
            (await _seed(graph, ns, query, 1, seeds, None, None))[0]
            or any((await _record_seeds(graph, ns, words, [], 1, None, None, None))[:2])
            or await _passage_hits(graph, ns, words, 1, None)
        ):
            return "stored_later"
    return "no_seeds_matched" if _searchable(query) else "no_terms"


@_flags_partial
async def retrieve(
    graph: SelfGraph,
    query: str | None,
    *,
    entity_ids: list[str] | None = None,
    strategy: str = "bfs",
    depth: int = 3,
    k: int = 20,
    max_nodes: int = 200,
    budget_tokens: int = 3000,
    as_of: AsOf | None = None,
    seeds: str = "bm25",
    skip_hubs: bool = False,
    numbered: int = 0,
    number_passages_only: bool = False,
    rerank: str = "off",
    diversity: float = 0.0,
    context_format: ContextFormat | ContextRenderer = "prompt",
    explain: bool = False,
    max_passages: int = _MAX_PASSAGES,
    types: list[str] | None = None,
    relation_types: frozenset[str] | None = None,
    source_ids: list[str] | None = None,
) -> RetrievalResult:
    """Retrieve graph context for a query via keyword seeds, or from given entities, and bounded traversal.

    Seeding climbs a ladder: "bm25" scores entities lexically, and every chunk in the namespace by BM25, so a fact
    held only in passage text is quoted; "synonyms" first adds the name of each schema
    entity type the query names by alias or synonym; "embeddings" also ranks entities by the graph embedder and
    fuses the two rankings. While fewer than k entities seed, the preferences whose key and the decisions whose title,
    summary, or rationale holds a query stem seed the entities they name, and those decisions are collected (see
    _record_seeds). When the query names a seed, the other matched entities that score below the best are weak; when
    it names none, those matched only on their type are, if another matches on its name or content. The walk and the
    context take them last (see _weak_seeds). When it names no entity, the ends of relations whose type it names, and
    relation_types allows, fill free seed places, up to _RELATION_SEEDS (see _relation_seeds). Beside any other seed
    they are weak and do not break ties between equally close relations.
    With entity_ids, those entities are the seeds at score 1.0, all of them whatever k is.

    Entities with at least HUB_DEGREE relations reached by the walk are listed in hubs, and a context line through
    one that is not a seed is marked "(via hub)": a link through a hub is weak evidence of a real connection.

    With as_of, the graph is read on the valid-time axis: each relation and preference at its version valid then
    (see version_as_of), and an entity when it was stored by then or is named by one of those versions or a decision
    effective then, so a backdated fact or decision shows with its entities. Decisions effective by then are kept
    unless they name an entity not visible then, and passages come from source versions stored by then. With
    as_of.known, only what was written by that time counts: later versions, invalidations, certifications,
    entities, decisions, and source versions are left out, so the read shows what the graph held then.

    @param graph (SelfGraph): the open graph to read.
    @param query (str | None): the natural-language query to seed from, or None to seed from entity_ids.
    @param entity_ids (list[str] | None): canonical entity ids to seed from at full score in place of a query; the
        names and aliases of those entities then rank the passages.
    @param strategy (str): "bfs" or "dfs" traversal order, or "ppr" to rank the BFS subgraph by PageRank.
    @param depth (int): the maximum number of hops from a seed.
    @param k (int): the maximum number of seed entities.
    @param max_nodes (int): the maximum number of entities to collect.
    @param budget_tokens (int): the assembled-context token budget.
    @param as_of (AsOf | None): the valid time to read the graph at, and the time it knew it by, or None for now.
    @param seeds (str): the seeding tier: "bm25", "synonyms", or "embeddings".
    @param skip_hubs (bool): do not walk through hubs other than the seeds.
    @param numbered (int): the number of the first context record, numbering each one and listing it in evidence,
        or 0 to leave the context unnumbered.
    @param number_passages_only (bool): number only the passages, leaving the graph records unnumbered.
    @param rerank (str): the reranking tier: "off", "lexical", "embeddings", or "custom" for the graph's reranker.
    @param diversity (float): how far a record that repeats the words of a higher one moves down, from 0 to 1.
    @param context_format (ContextFormat | ContextRenderer): a named or caller-supplied renderer.
    @param explain (bool): give each seed the parts of its score (see _seed_parts).
    @param max_passages (int): the most source passages to quote, 0 for graph records only.
    @param types (list[str] | None): keep only entities of these types, and the relations among them; the walk still
        passes through others, and entity_ids are always kept. None keeps all.
    @param relation_types (frozenset[str] | None): the stored relation types to walk and keep, or None for all.
    @param source_ids (list[str] | None): keep only the passages of these sources, and the facts and entities with
        evidence from them or that a kept fact names. None keeps all.
    @return (RetrievalResult): the seeds, the collected subgraph, the assembled context, and the hubs reached.
    """
    strategy = strategy.lower()
    if strategy not in STRATEGIES:
        raise ValidationError(f"strategy must be one of {', '.join(STRATEGIES)}, got {strategy!r}", field="strategy")
    for name, value, least in (
        ("depth", depth, 0),
        ("k", k, 1),
        ("max_nodes", max_nodes, 1),
        ("budget_tokens", budget_tokens, 1),
        ("max_passages", max_passages, 0),
    ):
        if value < least:
            raise ValidationError(f"{name} must be >= {least}, got {value}", field=name)

    ns = graph.namespace
    asked = _ops.explicit(as_of)
    valid = None if asked is None else await _ops.preferences_as_of(graph.store, ns, asked)
    matched: list[DecisionTrace] = []
    weak: set[str] = set()
    first: list[str] = []
    ranked: dict[str, dict[str, float]] = {}
    seed_tokens: set[str] = set()
    held_words: set[str] = set()
    typed = _type_keep(graph, types)
    sourced = None if source_ids is None else await _sourced(graph, ns, source_ids, as_of)
    if query is None:
        seeds_scored = await _id_seeds(graph, ns, entity_ids or [], asked, valid)
        topic = " ".join(n for e, _ in seeds_scored for n in (e.name, *e.aliases))
        query_tokens = _tokens(topic)
        seed_tier = "entity_ids"
    else:
        topic, query_tokens = query, _search_tokens(_code_words(query))
        seeds_scored, seed_tier, seed_tokens = await _seed(
            graph, ns, query, k, seeds, asked, valid, ranked=ranked, lead=True
        )
        held_words = {e.id for e, _ in seeds_scored}
        named = _named_seeds(seeds_scored, query_tokens, _short_tokens(query))
        weak = _weak_seeds(seeds_scored, seed_tier, named, seed_tokens)
        seeds_scored, matched = await _record_seeds(graph, ns, query_tokens, seeds_scored, k, as_of, asked, valid)
        if not named:
            ends = await _relation_seeds(
                graph, ns, query, query_tokens, seeds_scored, k, seeds != "bm25", as_of, asked, valid, relation_types
            )
            if seeds_scored:
                weak = weak.union(e.id for e, _ in ends)
                first = [e.id for e, _ in seeds_scored]
            seeds_scored = [*seeds_scored, *ends]
    seed_ids = [e.id for e, _ in seeds_scored]
    first = first or seed_ids
    known = {e.id: e for e, _ in seeds_scored}

    walk = "dfs" if strategy == "dfs" else "bfs"
    pool = max(max_nodes, min(_MAX_POOL, max_nodes * _POOL_FACTOR))
    cap = pool if strategy == "ppr" else max_nodes
    prefetch = cap if walk == "bfs" else pool
    terms = frozenset(_stems(query_tokens))
    dist, relations, hubs, reached = await _traverse(
        graph,
        ns,
        seed_ids,
        walk,
        depth,
        cap,
        prefetch,
        as_of,
        skip_hubs,
        terms=terms,
        weak=weak,
        follow=relation_types,
    )
    late = {eid for eid, d in dist.items() if d > depth}
    if strategy == "ppr":
        blocked = hubs - set(seed_ids) if skip_hubs else set()
        restarts = [(e, score * _WEAK_RESTART if e.id in weak else score) for e, score in seeds_scored]
        ranks = _ppr_rank(restarts, dist, relations, blocked)
        reached = reached or len(ranks) > max_nodes
        dist = {n: rank for n, rank in ranks.items() if rank < max_nodes}
        relations = _within(relations, dist)

    _, (decisions, stepped), preferences = await asyncio.gather(
        _load(graph, ns, known, dist),
        _collect_decisions(graph, ns, {r.id for r in relations}, dist, as_of),
        _collect_preferences(graph, ns, dist, valid, as_of),
    )
    entities = [known[eid] for eid in dist if eid in known]
    if asked is not None:
        entities = await _ops.entities_as_of(graph.store, ns, entities, asked)
    collected = {d.id for d in decisions}
    decisions = [*decisions, *(d for d in matched if d.id not in collected)]
    if asked is not None and decisions:
        decisions = await _visible_decisions(graph, ns, known, decisions, asked, valid or [])
    capped = stepped.union([d.id for d in decisions if d.id not in stepped][:max_nodes])
    decisions = [d for d in decisions if d.id in capped]
    if typed is not None or sourced is not None:
        entities, relations, preferences, decisions = _kept(
            entities, relations, preferences, decisions, set(entity_ids or ()), typed, sourced
        )
        dist = {e.id: dist[e.id] for e in entities}
    shown = {e.id: e for e in entities}
    read: tuple[dict[str, list[dict]], dict[str, dict | None]] = ({}, {})
    texts_read: dict[str, list[tuple[str, str, str]]] = {}
    chunks: dict[str, dict] = {}
    target: list[float] | None = [] if rerank == "embeddings" and query is not None else None
    near: dict[str, float] = {}
    weights: dict[str, float] = {}
    passages: dict[str, str] = {}
    judged: dict[str, bool] = {}
    if max_passages:
        judge = partial(
            _superseded_passages,
            graph,
            ns,
            as_of=as_of,
            backing={},
            retired={x.id: False for group in (relations, preferences) for x in group},
            versions_of=read[1],
            held=texts_read,
        )
        pick = partial(_current_first, judge=judge, judged=judged, limit=max_passages)
        if query is None:
            ranks = _fact_ranks(relations, preferences, decisions, dist)
            passages = await pick(
                await _collect_passages(
                    graph, ns, entities, dist, query_tokens, as_of, read, texts_read, chunks, source_ids, ranks
                )
            )
        else:
            choose = partial(_choose_passages, graph, ns, query, query_tokens, as_of, chunks, source_ids, read[1], pick)
            passages = await _look_again(partial(choose, target, near, weights))
    names = {e.id: _display_name(e) for e in entities}
    mentioned = {e for p in preferences for e in (p.subject_entity, p.value_entity, p.about_entity) if e}
    for d in decisions:
        mentioned.update(x for x in (d.outcome_entity, *d.alternative_entities) if x)
    await _load(graph, ns, known, sorted(mentioned - names.keys()))
    for eid in mentioned - names.keys():
        if eid in known:
            names[eid] = _display_name(known[eid])
    if asked is not None:
        preferences = [p for p in preferences if p.subject_entity in names and p.value_entity in names]
    hubs = {h for h in hubs if h in dist}
    marked = hubs - set(seed_ids)
    order = (
        None
        if rerank == "off" and not diversity
        else partial(
            _rerank,
            graph,
            rerank,
            diversity,
            topic,
            {e.id: _entity_line(e, typed=False) for e in entities},
            target,
            near,
        )
    )
    conflicts = await _conflicts(graph, ns, relations, as_of)
    conflicts = sorted([*conflicts, *_preference_conflicts(preferences)], key=lambda c: (c.endpoint, c.type, c.side))
    checked = [x.id for group in (preferences, decisions) for x in group]
    unread = {r.id for r in relations}
    if order is not None:
        checked, unread = [*checked, *(r.id for r in relations)], set()
    sources = await _evidence_sources(graph, ns, checked, as_of, read)
    unsourced = {i for i in checked if i not in sources}
    tries = 0
    while True:
        spare: set[str] = set()
        decided: set[str] = set()
        cuts = dict(chunks)
        prompt, records = await _assemble(
            passages,
            entities,
            relations,
            preferences,
            decisions,
            names,
            dist,
            budget_tokens,
            marked,
            numbered,
            order,
            sorted(first, key=weak.__contains__) if first and first[0] in weak else first,
            {rid for c in conflicts for rid in c.relations},
            unsourced,
            terms,
            late,
            {cid for cid, late in judged.items() if late},
            number_passages_only,
            spare,
            weights,
            cuts,
            decided,
        )
        checked = [r.id for r in relations if r.id in unread and (r.id in decided or tries == 2)]
        found = await _evidence_sources(graph, ns, checked, as_of, read) if checked else {}
        sources.update(found)
        unread.difference_update(checked)
        tries += 1
        if len(found) == len(checked):
            break
        unsourced.update(i for i in checked if i not in found)
    chunks = cuts
    shown_entities = [r.id for r in records if r.kind == "entity"]
    sources.update(await _evidence_sources(graph, ns, shown_entities, as_of, read))
    await _attach_sources(graph, ns, records, sources, read, chunks)
    subgraph = Subgraph(entities=entities, relations=relations, preferences=preferences, decisions=decisions)
    context, records = fit_context(
        context_format,
        ContextData(subgraph=subgraph, records=records),
        prompt,
        budget_tokens,
        budget_tokens * _PASSAGE_BUDGET_PERCENT // 100,
        spare,
    )
    evidence = (
        [ContextEvidence.model_validate(r.model_dump()) for r in records if r.n is not None] if numbered else None
    )

    _log.debug(
        "retrieve: %d seeds, %d entities, %d relations, %d passages",
        len(seed_ids),
        len(entities),
        len(relations),
        len(passages),
    )
    reason = None
    if not records:
        if seeds_scored:
            reason = "no_visible_context"
        elif query is None:
            reason = "stored_later"
        else:
            reason = await _empty_reason(graph.store, ns, await _unseeded(graph, ns, query, seeds, asked))
    similar = _ops.similar_namespaces(ns, await _ops.list_namespaces(graph.store)) if reason == "empty_graph" else []
    nodes = [e for e in entities if not e.placeholder]
    return RetrievalResult(
        reason=reason,
        query=query or "",
        strategy=strategy,
        seeds=[
            RetrievalSeed(
                id=e.id,
                score=s,
                matched=_seed_matched(e, seed_tokens, _short_tokens(query or "")) if e.id in held_words else [],
                entity=shown.get(e.id, e),
                parts=_seed_parts(e, ranked, seed_tokens, _short_tokens(query or "")) if explain else None,
            )
            for e, s in seeds_scored
        ],
        subgraph=subgraph,
        context=context,
        tiers={"seeds": seed_tier, "traversal": strategy, "rerank": rerank},
        hubs=sorted(hubs),
        evidence=evidence,
        context_records=records,
        conflicts=conflicts,
        similar=similar,
        context_tokens=context_tokens(context) if context else 0,
        omitted_records=len(passages) + sum(map(len, (relations, preferences, decisions, nodes))) - len(records),
        max_nodes_reached=reached,
    )


def _matched(tokens: set[str], folded: str, stems: Collection[str]) -> list[str]:
    """List the query tokens a hit holds: by stem among its tokens, or as a substring as the grep boost counts.

    @param tokens (set[str]): the query tokens.
    @param folded (str): the hit's folded text, or "" to skip substrings.
    @param stems (Collection[str]): the stems of the hit's tokens.
    @return (list[str]): the matched tokens, sorted.
    """
    return sorted(t for t in tokens if stem(t) in stems or _grep_score({t}, folded))


def _lone_counts(lone: Iterable[str], said: Collection[str], text: str, identity: str) -> dict[str, int]:
    """Count each lone unspaced-script character a chunk holds, inside longer runs too, in the form its tokens have.

    @param lone (Iterable[str]): the characters to count.
    @param said (Collection[str]): the chunk's stems.
    @param text (str): the chunk's text.
    @param identity (str): the chunk's section and text.
    @return (dict[str, int]): the count of each one held; a kanji in a chunk with kana counts only where it stands alone
        between non-kanji characters.
    """
    folded, body = _plain(identity), _plain(text)
    kana = _HIRAGANA.search(body) is not None
    return {
        t: max(_HAN_RUN.findall(folded).count(t) if kana and _HAN_RUN.fullmatch(t) else folded.count(t), 1)
        for t in lone
        if _holds((t,), said, body)
    }


def _lone_terms(terms: Iterable[str]) -> list[str]:
    """List the query stems that are one unspaced-script character, which a word index cannot find inside longer runs.

    @param terms (Iterable[str]): the query stems.
    @return (list[str]): the characters.
    """
    return [t for t in terms if len(t) == 1 and _UNSPACED.match(t)]


def _lone_doc(lone: list[str], section: str, text: str) -> tuple[int, dict[str, int], bytes]:
    """Tokenize a chunk as _passage_doc does, with _lone_counts of the query's lone characters.

    @param lone (list[str]): the characters, from _lone_terms.
    @param section (str): the chunk's section, or "".
    @param text (str): the chunk's stripped text.
    @return (tuple[int, dict[str, int], bytes]): the chunk's token count, stem counts, and stem ids in text order.
    """
    doc = _passage_doc(section, text)
    extra = _lone_counts(lone, doc[1], text, f"{section}\n{text}") if lone else None
    return (doc[0], {**doc[1], **extra}, doc[2]) if extra else doc


async def _passage_hits(
    graph: SelfGraph,
    ns: str,
    query_tokens: set[str],
    k: int,
    as_of: AsOf | None,
    pairs: Sequence[tuple[str, str]] = (),
    explain: bool = False,
    sources: Collection[str] | None = None,
    link: bool = False,
) -> list[SearchHit]:
    """Score every quotable chunk in the namespace by BM25 against the query, one hit per text at its lowest chunk id.

    A lone unspaced-script query character counts once for each time a chunk holds it, as _holds finds it.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param query_tokens (set[str]): the query tokens.
    @param k (int): the most passages to keep.
    @param as_of (AsOf | None): read only the source versions quotable at this time, as retrieve does.
    @param pairs (Sequence[tuple[str, str]]): the query's adjacent stem pairs, from _query_pairs, for the phrase bonus.
    @param explain (bool): give each hit the BM25 and phrase parts of its score.
    @param sources (Collection[str] | None): read only the versions of these sources, or None for all.
    @param link (bool): raise the passages that names link to the best ones.
    @return (list[SearchHit]): the best k passage hits, ties by chunk id.
    """
    terms, stats = _stems(query_tokens), None
    if link:

        async def linked() -> list[SearchHit]:
            """Read the passages and rank them with their links.

            @return (list[SearchHit]): the best k passage hits.
            """
            source, index = await _passage_source(graph, ns, terms, as_of, sources)
            return await _indexed_hits(graph, ns, index, query_tokens, k, pairs, explain, source)

        return await _look_again(linked)
    lone = _lone_terms(terms)

    async def indexed() -> list[SearchHit] | None:
        index = None if lone or sources is not None else await _passage_index(graph, ns, terms, as_of)
        return index and await _indexed_hits(graph, ns, index, query_tokens, k, pairs, explain)

    if (ranked := await _look_again(indexed)) is not None:
        return ranked
    found: dict[str, tuple[str, SearchPassage, tuple[int, dict[str, int], bytes]]] = {}
    seen_texts: set[str] = set()
    async for page in _ops.scan_nodes(graph.store, ns, L_SOURCE_VERSION):
        versions = {v["id"]: v for v in page if _quotable(v, as_of) and (sources is None or v["source_id"] in sources)}
        docs = []
        for sv, chunks in (await _chunk_texts(graph, ns, list(versions))).items():
            for section, text, cid in chunks:
                doc = _lone_doc(lone, section, text)
                identity = f"{section}\n{text}"
                if identity not in seen_texts:
                    docs.append(doc)
                    seen_texts.add(identity)
                if (text not in found or cid < found[text][0]) and not terms.isdisjoint(doc[1]):
                    passage = SearchPassage(
                        source_id=versions[sv]["source_id"], source_version=sv, section=section, text=text
                    )
                    found[text] = (cid, passage, doc)
        stats = _count_stats(terms, docs, stats)
    if stats is None:
        return []
    idf, avgdl = _passage_weights(stats)
    hits = []
    for cid, p, doc in found.values():
        score, words, phrase = _passage_score(terms, pairs, idf, doc, avgdl)
        parts = ScoreParts(words=words, substring=0.0, phrase=phrase, link=0.0) if explain else None
        hits.append(
            SearchHit(
                kind="passage", id=cid, score=score, matched=_matched(query_tokens, "", doc[1]), passage=p, parts=parts
            )
        )
    return heapq.nsmallest(k, hits, key=lambda h: (-h.score, h.id))


async def search(
    graph: SelfGraph,
    query: str,
    *,
    types: list[str] | None,
    kinds: tuple[str, ...],
    k: int,
    seeds: str,
    rerank: str,
    as_of: AsOf | None,
    explain: bool = False,
    source_ids: list[str] | None = None,
) -> SearchResult:
    """Rank entities and passages for a query without walking the graph: seeding recall, then the rerank tier.

    @param graph (SelfGraph): the open graph.
    @param query (str): the query.
    @param types (list[str] | None): the entity types to keep; a schema alias matches its type, and a type its
        subtypes. None keeps all.
    @param kinds (tuple[str, ...]): "entity", "passage", or both.
    @param k (int): the most hits to return.
    @param seeds (str): the seeding tier for entities.
    @param rerank (str): the reranking tier: "off", "lexical", "embeddings", or "custom".
    @param as_of (AsOf | None): read the graph at this time, as retrieve does, or None for now.
    @param explain (bool): give each hit the parts of its score, the rerank score among them.
    @param source_ids (list[str] | None): keep only the passages of these sources and the entities with evidence from
        them, or None for all.
    @return (SearchResult): the hits, best first, ties by id, and the tiers that ran.
    """
    ns, hits, tier = graph.namespace, [], "bm25"
    if "entity" in kinds:
        asked = _ops.explicit(as_of)
        valid = None if asked is None else await _ops.preferences_as_of(graph.store, ns, asked)
        sourced = None if source_ids is None else await _sourced(graph, ns, source_ids, as_of)
        keep = _keep(_type_keep(graph, types), sourced)
        ranked: dict[str, dict[str, float]] = {}
        scored, tier, tokens = await _seed(
            graph, ns, query, k, seeds, asked, valid, keep, for_search=True, ranked=ranked
        )
        for e, score in scored:
            folded, doc = _entity_doc(e)
            parts = _seed_parts(e, ranked, tokens, _short_tokens(query)) if explain else None
            matched = _matched(tokens, folded, _stems(doc))
            hits.append(SearchHit(kind="entity", id=e.id, score=score, matched=matched, entity=e, parts=parts))
    if "passage" in kinds:
        words = _search_tokens(_code_words(query))
        pairs = _query_pairs(query, _stems(words))
        alone = "entity" not in kinds
        hits += await _passage_hits(
            graph, ns, words, k, as_of, pairs=pairs, explain=explain, sources=source_ids, link=alone
        )
    if rerank != "off" and hits:
        texts = [_entity_text(h.entity) if h.entity else h.passage.text for h in hits]
        scores = await _rerank_scores(graph, rerank, query, texts)
        hits = [
            h.model_copy(
                update={"score": float(s), "parts": h.parts and h.parts.model_copy(update={"rerank": float(s)})}
            )
            for h, s in zip(hits, scores, strict=True)
        ]
    hits.sort(key=lambda h: (-h.score, h.id))
    return SearchResult(
        query=query,
        hits=hits[:k],
        tiers={"seeds": tier, "rerank": rerank},
        reason=None
        if hits
        else await _empty_reason(graph.store, ns, "no_matches" if _searchable(query) else "no_terms"),
    )


def require_hops(name: str, value: object) -> None:
    """Validate the hop bound of neighbors or find_path.

    @param name (str): the argument name, for the message.
    @param value (object): the hop bound.
    @return (None): nothing; raises ValidationError unless it is an integer from 1 to MAX_DEPTH.
    """
    _ops._require_int(name, value)
    if not 1 <= value <= MAX_DEPTH:  # type: ignore[operator]
        raise ValidationError(f"{name} must be between 1 and {MAX_DEPTH}, got {value}", field=name)


def followed(direction: object, types: list[str] | None, schema: Schema | None) -> frozenset[str] | None:
    """Validate a walk's direction and turn the relation types it follows into stored type names.

    @param direction (object): "out", "in", or "both".
    @param types (list[str] | None): the relation types to follow, or None for every type.
    @param schema (Schema | None): the active schema; a type or alias follows its type and every alias of it.
    @return (frozenset[str] | None): the normalized relation types, or None for every type.
    """
    if direction not in DIRECTIONS:
        raise ValidationError(f"direction must be one of {', '.join(DIRECTIONS)}, got {direction!r}", field="direction")
    if types is None:
        return None
    _ops._require_list("types", types)
    if not types:
        raise ValidationError("types must name at least one relation type", field="types")
    return frozenset(form for t in types for form in relation_type_forms(t, schema))


def _steps(relations: list[Relation], node: str, direction: str, types: frozenset[str] | None):
    """Yield the relations a walk may follow from one entity, with the entity each leads to and the way it is walked.

    @param relations (list[Relation]): the entity's adjacent relations.
    @param node (str): the entity id.
    @param direction (str): "out" follows relations from the entity, "in" relations to it, "both" either.
    @param types (frozenset[str] | None): the relation types to follow, or None for every type.
    @return (Iterator[tuple[Relation, str, str]]): each relation, the other entity id, and "out" or "in".
    """
    for rel in relations:
        if types is not None and rel.type not in types:
            continue
        if rel.from_entity == node and direction != "in":
            yield rel, rel.to_entity, "out"
        elif rel.to_entity == node and direction != "out":
            yield rel, rel.from_entity, "in"


async def _endpoint(graph: SelfGraph, ns: str, eid: str, as_of: AsOf | None = None) -> Entity:
    """Read the entity a walk starts or ends at.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param eid (str): the canonical entity id.
    @param as_of (AsOf | None): when explicit, require the entity to be visible at that point in time.
    @return (Entity): the entity; raises NotFoundError when it does not exist or is not visible at as_of.
    """
    entity = await _ops.get_entity(graph.store, ns, eid)
    if entity is None:
        raise await _ops.missing_entity(graph.store, ns, eid)
    if (asked := _ops.explicit(as_of)) is not None and (
        not _ops._known_by(entity.created_at, asked.known)
        if asked.window is not None
        else eid not in await _visible_ids(graph, [entity], asked)
    ):
        raise await _ops.missing_entity(graph.store, ns, eid)
    return entity


async def _first_stored(graph: SelfGraph, ns: str, known: dict[str, Entity], ids: list[str], count: int) -> list[str]:
    """Load entities in order until count of them are found, skipping any that were deleted.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param known (dict[str, Entity]): the entities loaded so far, by id, updated in place.
    @param ids (list[str]): the candidate entity ids, in the order to keep them.
    @param count (int): the most entities to keep.
    @return (list[str]): up to count stored entity ids, in that order.
    """
    stored: list[str] = []
    position = 0
    while len(stored) < count and position < len(ids):
        batch = ids[position : position + count - len(stored)]
        position += len(batch)
        await _load(graph, ns, known, batch)
        stored += [eid for eid in batch if eid in known]
    return stored


async def _bridged(
    graph: SelfGraph,
    ns: str,
    level: list[str],
    adjacency: dict[str, list[Relation]],
    known: dict[str, Entity],
    dist: dict[str, int],
    direction: str,
    as_of: AsOf | None,
    bridge: Bridge,
) -> list[tuple[Relation, str]]:
    """Find the steps between a type and its constructor, and between a type with none of its own and its base.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param level (list[str]): the entity ids to step from.
    @param adjacency (dict[str, list[Relation]]): their adjacent relations, read in the walk's direction.
    @param known (dict[str, Entity]): the entities loaded so far, by id, updated in place.
    @param dist (dict[str, int]): the entities already reached, which are skipped.
    @param direction (str): "in" or "out".
    @param as_of (AsOf | None): the time to read the graph at, or None for now.
    @param bridge (Bridge): the relations to step over.
    @return (list[tuple[Relation, str]]): each relation to follow and the entity it leads to.
    """
    holds, constructs, extends, inherits = bridge
    links = [
        (rel, other)
        for node in level
        for rel, other, _ in _steps(adjacency[node], node, direction, frozenset((holds, extends)))
        if other not in dist
    ]
    await _load(graph, ns, known, [other for _, other in links])
    links = [
        (rel, other)
        for rel, other in links
        if other in known
        and (constructs if rel.type == holds else inherits)(known[rel.from_entity], known[rel.to_entity])
    ]
    subs = sorted({rel.from_entity for rel, _ in links if rel.type == extends})
    members = adjacency if direction == "out" else await _neighbors(graph, ns, subs, as_of, "out")
    held = [rel for sub in subs for rel in members[sub] if rel.type == holds]
    await _load(graph, ns, known, [rel.to_entity for rel in held])
    own = {
        rel.from_entity
        for rel in held
        if rel.to_entity in known and constructs(known[rel.from_entity], known[rel.to_entity])
    }
    return [(rel, other) for rel, other in links if rel.type == holds or rel.from_entity not in own]


async def _walk(
    graph: SelfGraph,
    starts: list[Entity],
    depth: int | None,
    direction: str,
    types: frozenset[str] | None,
    limit: int,
    as_of: AsOf | None,
    bridge: Bridge | None = None,
    keep: Callable[[Entity], bool] | None = None,
) -> tuple[list[Entity], dict[str, int], dict[str, Relation], dict[str, Relation], bool]:
    """Walk breadth first from some entities with one batched adjacency read per hop, keeping the nearest, then by id.

    @param graph (SelfGraph): the open graph.
    @param starts (list[Entity]): the distinct entities to start from.
    @param depth (int | None): the most hops, or None to walk until nothing new is reached.
    @param direction (str): "out", "in", or "both".
    @param types (frozenset[str] | None): the relation types to follow, or None for every type.
    @param limit (int): the most entities to reach, not counting the starts.
    @param as_of (AsOf | None): the valid time to read the graph at, and the time it knew it by, or None for now.
    @param bridge (Bridge | None): the relations that lead through a constructor, also followed, or None for none.
    @param keep (Callable[[Entity], bool] | None): return, and count toward limit, only the entities reached that pass
        this check, while still walking through the others, or None for all.
    @return (tuple[list[Entity], dict[str, int], dict[str, Relation], dict[str, Relation], bool]): the starts and the
        entities reached in order, each one's distance, every relation walked by id, the lowest id relation that
        first reached each entity, and whether limit cut the walk.
    """
    ns = graph.namespace
    known = {start.id: start for start in starts}
    dist = dict.fromkeys(known, 0)
    walked: dict[str, Relation] = {}
    via: dict[str, Relation] = {}
    level = list(known)
    reached: list[str] = []
    truncated = False
    hop = 0
    while level and hop != depth:
        hop += 1
        adjacency = await _neighbors(graph, ns, level, as_of, direction)
        first: dict[str, Relation] = {}
        for node in level:
            for rel, other, _ in _steps(adjacency[node], node, direction, types):
                walked[rel.id] = rel
                if other not in dist and (other not in first or rel.id < first[other].id):
                    first[other] = rel
        if bridge is not None:
            for rel, other in await _bridged(graph, ns, level, adjacency, known, dist, direction, as_of, bridge):
                walked[rel.id] = rel
                if other not in first or rel.id < first[other].id:
                    first[other] = rel
        room = limit - len(reached)
        level = await _first_stored(graph, ns, known, sorted(first), room + 1 if keep is None else len(first))
        kept = level if keep is None else [eid for eid in level if keep(known[eid])]
        truncated = len(kept) > room
        reached += kept[:room]
        if truncated:
            level = kept[:room]
        for eid in level:
            dist[eid] = hop
            via[eid] = first[eid]
        if truncated:
            break
    entities = [*starts, *(known[eid] for eid in reached)]
    if (asked := _ops.explicit(as_of)) is not None:
        entities = await _ops.entities_as_of(graph.store, ns, entities, asked)
    return entities, dist, walked, via, truncated


@_flags_partial
async def neighbors(
    graph: SelfGraph,
    entity_id: str,
    *,
    depth: int,
    direction: str,
    types: frozenset[str] | None,
    limit: int,
    as_of: AsOf | None = None,
) -> NeighborsResult:
    """List the entities within depth hops of one entity, with one batched adjacency read per hop.

    The walk follows current relations, or with as_of the versions valid then, as retrieve does. Entities are
    ordered by distance, then id; the first limit of them are kept, and the walk stops once more were reached.

    @param graph (SelfGraph): the open graph to read.
    @param entity_id (str): the canonical id of the entity to start from.
    @param depth (int): the most hops from it.
    @param direction (str): "out", "in", or "both".
    @param types (frozenset[str] | None): the relation types to follow, or None for every type.
    @param limit (int): the most entities to return, not counting the start.
    @param as_of (AsOf | None): the valid time to read the graph at, and the time it knew it by, or None for now.
    @return (NeighborsResult): the start, each entity reached with its distance, the relations walked among them,
        and whether limit cut the list; raises NotFoundError when the start does not exist.
    """
    start = await _endpoint(graph, graph.namespace, entity_id, as_of)
    entities, dist, walked, _, truncated = await _walk(graph, [start], depth, direction, types, limit, as_of)
    return NeighborsResult(
        start=entities[0],
        neighbors=[Neighbor(entity=e, distance=dist[e.id]) for e in entities[1:]],
        relations=sorted(_within(walked.values(), dist), key=lambda r: r.id),
        truncated=truncated,
    )


@_flags_partial
async def impact(
    graph: SelfGraph,
    entity_id: str,
    *,
    direction: str,
    types: frozenset[str],
    max_depth: int | None,
    limit: int,
    as_of: AsOf | None = None,
    bridge: Bridge | None = None,
    keep: Callable[[Entity], bool] | None = None,
) -> ImpactResult:
    """Follow relations of the given types from one entity, one way, until nothing new is reached or max_depth.

    @param graph (SelfGraph): the open graph to read.
    @param entity_id (str): the canonical id of the entity to start from.
    @param direction (str): "in" for what reaches it, "out" for what it reaches.
    @param types (frozenset[str]): the relation types to follow.
    @param max_depth (int | None): the most hops, or None for no bound.
    @param limit (int): the most entities to return, not counting the start.
    @param as_of (AsOf | None): the valid time to read the graph at, and the time it knew it by, or None for now.
    @param bridge (Bridge | None): the relations that lead through a constructor, also followed, or None for none.
    @param keep (Callable[[Entity], bool] | None): list only the entities reached that pass this check, or None for all.
    @return (ImpactResult): the start, each entity reached with its distance and the relation that first reached it,
        and whether limit cut the list; raises NotFoundError when the start does not exist.
    """
    start = await _endpoint(graph, graph.namespace, entity_id)
    entities, dist, _, via, truncated = await _walk(
        graph, [start], max_depth, direction, types, limit, as_of, bridge, keep
    )
    return ImpactResult(
        start=entities[0],
        reached=[ImpactedEntity(entity=e, distance=dist[e.id], via=via[e.id]) for e in entities[1:]],
        truncated=truncated,
    )


def _trace(
    source: str,
    reached: tuple[dict[str, int], dict[str, int]],
    relations: dict[str, Relation],
    direction: str,
) -> list[tuple[Relation, str, str]]:
    """Pick the shortest path two meeting searches found, taking the lowest entity id, then relation id, at each step.

    The path runs through the entities both searches reached with the least total distance, so it holds even when a
    store cut one side's read short and the two searches met before their last levels.

    @param source (str): the start entity id.
    @param reached (tuple[dict[str, int], dict[str, int]]): each entity's distance from the start and from the end.
    @param relations (dict[str, Relation]): every relation the searches followed, by id.
    @param direction (str): the way the path travels: "out", "in", or "both".
    @return (list[tuple[Relation, str, str]]): each step's relation, "out" or "in", and the entity it reaches.
    """
    forward, backward = reached
    length, middle = min((d + backward[n], -d) for n, d in forward.items() if n in backward)
    middle = -middle
    travel: dict[str, list[tuple[str, str, Relation, str]]] = {}
    for rel in relations.values():
        if direction != "in":
            travel.setdefault(rel.from_entity, []).append((rel.to_entity, rel.id, rel, "out"))
        if direction != "out":
            travel.setdefault(rel.to_entity, []).append((rel.from_entity, rel.id, rel, "in"))
    on_path = [{n for n, d in forward.items() if d == middle and backward.get(n) == length - middle}]
    for i in range(middle - 1, -1, -1):
        after = on_path[0]
        on_path.insert(0, {n for n, d in forward.items() if d == i and any(o in after for o, *_ in travel.get(n, ()))})

    def fits(node: str, position: int) -> bool:
        return node in on_path[position] if position <= middle else backward.get(node) == length - position

    steps = []
    node = source
    for position in range(1, length + 1):
        node, _, rel, way = min((c for c in travel[node] if fits(c[0], position)), key=lambda c: (c[0], c[1]))
        steps.append((rel, way, node))
    return steps


async def _shortest(
    graph: SelfGraph,
    ns: str,
    source: str,
    target: str,
    max_depth: int,
    direction: str,
    types: frozenset[str] | None,
    as_of: AsOf | None,
) -> list[tuple[Relation, str, str]] | None:
    """Find a shortest path by searching from both ends a whole level at a time, growing the smaller frontier.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace to read.
    @param source (str): the start entity id.
    @param target (str): the end entity id.
    @param max_depth (int): the most hops.
    @param direction (str): the way the path travels: "out", "in", or "both".
    @param types (frozenset[str] | None): the relation types to follow, or None for every type.
    @param as_of (AsOf | None): read the relations valid at this time instead of the current ones.
    @return (list[tuple[Relation, str, str]] | None): the steps, or None when no path is that short.
    """
    if source == target:
        return []
    reached = ({source: 0}, {target: 0})
    frontier = [[source], [target]]
    ways = (direction, {"out": "in", "in": "out"}.get(direction, direction))
    hops = [0, 0]
    relations: dict[str, Relation] = {}
    while hops[0] + hops[1] < max_depth and frontier[0] and frontier[1]:
        side = 0 if len(frontier[0]) <= len(frontier[1]) else 1
        seen, other = reached[side], reached[1 - side]
        hops[side] += 1
        adjacency = await _neighbors(graph, ns, frontier[side], as_of)
        following = []
        for node in frontier[side]:
            for rel, nxt, _ in _steps(adjacency[node], node, ways[side], types):
                relations[rel.id] = rel
                if nxt not in seen:
                    seen[nxt] = hops[side]
                    following.append(nxt)
        frontier[side] = following
        if any(n in other for n in following):
            return _trace(source, reached, relations, direction)
    return None


@_flags_partial
async def find_path(
    graph: SelfGraph,
    from_id: str,
    to_id: str,
    *,
    max_depth: int,
    direction: str,
    types: frozenset[str] | None,
    as_of: AsOf | None = None,
) -> PathResult:
    """Find one shortest path between two entities over current relations, or the versions valid at as_of.

    Among paths of the same length, the one with the lowest entity id, then relation id, at each step wins.

    @param graph (SelfGraph): the open graph to read.
    @param from_id (str): the canonical id of the entity the path starts at.
    @param to_id (str): the canonical id of the entity it ends at.
    @param max_depth (int): the most hops.
    @param direction (str): "out" walks relations the way they point, "in" against it, "both" either way.
    @param types (frozenset[str] | None): the relation types to follow, or None for every type.
    @param as_of (AsOf | None): the valid time to read the graph at, and the time it knew it by, or None for now.
    @return (PathResult): the ends, whether a path was found, and its steps; raises NotFoundError when an end does
        not exist.
    """
    ns = graph.namespace
    start = await _endpoint(graph, ns, from_id, as_of)
    end = await _endpoint(graph, ns, to_id, as_of)
    steps = await _shortest(graph, ns, start.id, end.id, max_depth, direction, types, as_of)
    known = {start.id: start, end.id: end}
    await _load(graph, ns, known, [eid for _, _, eid in steps or ()])
    entities = list(known.values())
    if (asked := _ops.explicit(as_of)) is not None:
        entities = await _ops.entities_as_of(graph.store, ns, entities, asked)
    found = {e.id: e for e in entities}
    return PathResult(
        start=found[start.id],
        end=found[end.id],
        found=steps is not None,
        steps=[PathStep(relation=rel, direction=way, entity=found[eid]) for rel, way, eid in steps or ()],
    )


def _term_words(text: str) -> list[str]:
    """Split text into accent-free content runs, dropping possessive and contraction endings but "won't"/"can't".

    @param text (str): the question, name, or synonym.
    @return (list[str]): the content tokens, repeats kept.
    """
    folded = _fold(text)
    words: list[str] = []
    last = 0
    for m in _IRREGULAR.finditer(folded):
        words += _plain_runs(_CLITIC.sub("", folded[last : m.start()]))
        words.append(m.group().replace("’", "'").replace("ʼ", "'"))
        last = m.end()
    return words + _plain_runs(_CLITIC.sub("", folded[last:]))


def _segments(word: str, inside: set[str], longest: int) -> list[str]:
    """Split an unspaced CJK, Thai, Lao, Khmer, or Burmese word at the names it holds and at its question words.

    @param word (str): one accent-free content word.
    @param inside (set[str]): the names to find in it, each written without spaces.
    @param longest (int): the length of the longest name or question word.
    @return (list[str]): the names and the stretches between them, without question words, edge particles, or kana.
    """
    if word.isascii() or not _UNSPACED.search(word):
        return [word]
    known = inside | _UNSPACED_FILLER
    tail = _trailing(word)
    out: list[str] = []
    start = i = 0
    while i < len(word):
        size = next(
            (
                n
                for n in range(min(longest, len(word) - i), 1, -1)
                if word[i : i + n] in known
                and not _MARK.match(word, i)
                and not _MARK.match(word, i + n)
                and (word[i : i + n] in inside or tail[i + n] or not _SEA_CHAR.match(word, i))
            ),
            0,
        )
        if not size:
            i += 1
            continue
        out += _leftover(word[start:i], word)
        if word[i : i + size] in inside:
            out.append(word[i : i + size])
        start = i = i + size
    return out + _leftover(word[start:], word)


def _trailing(word: str) -> list[bool]:
    """Mark each position of a word that only question words follow, none of them cut before a combining mark.

    @param word (str): one accent-free content word.
    @return (list[bool]): for each position up to the word's length, whether the rest is question words.
    """
    ends = [False] * len(word) + [True]
    for j in range(len(word) - 1, -1, -1):
        ends[j] = any(
            ends[j + n] and word[j : j + n] in _UNSPACED_FILLER and not _MARK.match(word, j + n)
            for n in range(2, min(_FILLER_LONGEST, len(word) - j) + 1)
        )
    return ends


def _leftover(piece: str, word: str) -> list[str]:
    """Split a stretch between names at its kana, unless the whole word is kana, and trim particles from its ends.

    @param piece (str): the stretch.
    @param word (str): the word holding it.
    @return (list[str]): its content parts.
    """
    parts = [piece] if _HIRAGANA.fullmatch(word) else _HIRAGANA.split(piece)
    trimmed = [part.strip(_EDGE_FILLER) for part in parts]
    return [
        cut if len(cut) > 1 else part
        for part, cut in zip(parts, trimmed, strict=True)
        if cut and part not in _LONE_FILLER and not (len(part) == 1 and _HIRAGANA.fullmatch(part))
    ]


def _holds(need: Iterable[str], said: Collection[str], text: str) -> bool:
    """Tell whether a passage's stems hold every needed stem, a lone unspaced-script character in any pair, but a lone
    kanji in a passage with kana only where it stands alone between non-kanji characters.

    @param need (Iterable[str]): the stems to find.
    @param said (Collection[str]): the passage's stems.
    @param text (str): the passage.
    @return (bool): whether each one is there.
    """
    kana = _HIRAGANA.search(text) is not None
    return all(
        s in said
        or (
            len(s) == 1
            and _UNSPACED.match(s) is not None
            and any(s in p for p in said)
            and not (kana and _HAN_RUN.fullmatch(s) and s not in _HAN_RUN.findall(text))
        )
        for s in need
    )


def _figure_words(text: str) -> list[str]:
    """Split text into content runs like _term_words, but keep a number with . or , between digits whole, and a number
    with a sign, currency mark, or percent mark whole with the rest of the word it starts.

    @param text (str): the question, name, or synonym.
    @return (list[str]): the content tokens, repeats kept.
    """
    words: list[str] = []
    last = 0
    for start, end, (sign, mark, _, percent) in _number_spans(text):
        if start >= last and (sign or mark or percent):
            words += _unsigned_words(text[last:start])
            last = _WORD_TAIL.match(text, end).end()
            words.append(_plain(_fold(text[start:last])))
    return words + _unsigned_words(text[last:])


def _unsigned_words(text: str) -> list[str]:
    """Split text into content runs like _term_words, but keep a number with . or , between digits whole.

    @param text (str): the question, name, or synonym.
    @return (list[str]): the content tokens, repeats kept.
    """
    words: list[str] = []
    last = 0
    for m in _FIGURE.finditer(text):
        words += _term_words(text[last : m.start()])
        words.append(_plain(_fold(m[0])))
        last = m.end()
    return words + _term_words(text[last:])


def _question_words(question: str, names: Iterable[str], figures: bool = False) -> list[str]:
    """Split a question into its content words, each unspaced-script word split at the names it holds, filler left out.

    @param question (str): the question.
    @param names (Iterable[str]): the entity names, aliases, and schema term forms to split unspaced words at.
    @param figures (bool): keep a number with . or , between digits as one word.
    @return (list[str]): the words, in question order.
    """
    inside = {joined for joined in ("".join(_term_words(n)) for n in names) if _UNSPACED.search(joined)}
    reach = max([_FILLER_LONGEST, *map(len, inside)])
    split = _figure_words if figures else _term_words
    return [s for w in split(question) for s in _segments(w, inside, reach) if s not in _FILLER]


def _soft_words(question: str) -> set[str]:
    """Find the function words of a question, which count as terms only when they spell a stored name.

    A word counts in lowercase, or capitalized as the first word, so May and US in mid-sentence stay terms, also when
    the question holds the word in lowercase too.

    @param question (str): the question.
    @return (set[str]): the accent-free function words.
    """
    runs = _word_runs(normalize_text(question))
    named = {_plain(w) for i, w in enumerate(runs) if w != w.lower() and (i > 0 or w[1:] != w[1:].lower())}
    return {w for w in map(_plain, runs) if w in _SOFT and w not in named}


def _heads(word: str) -> list[str]:
    """List the character pairs an unspaced-script name inside a word can start with, the start of every name of two or
    more characters that _segments can find there.

    @param word (str): one accent-free word, or a name's words joined.
    @return (list[str]): the word's character pairs, none when it has no unspaced-script character.
    """
    return [word[i : i + 2] for i in range(len(word) - 1)] if _UNSPACED.search(word) else []


def _question_terms(question: str, names: Iterable[str]) -> list[str]:
    """Split a question into terms: each longest run of its content tokens that spells a multi-word name or alias,
    and every other content token on its own, except filler words such as "where", "tell", and "me".

    @param question (str): the question.
    @param names (Iterable[str]): the entity names, aliases, and schema term forms a run may spell, ignoring a plain
        plural ending.
    @return (list[str]): the distinct terms, in question order.
    """
    names = list(names)
    words = _question_words(question, names, figures=True)
    stems = [stem(w) for w in words]
    spelled = {phrase for phrase in (tuple(map(stem, _figure_words(n))) for n in names) if len(phrase) > 1}
    longest = max(map(len, spelled), default=1)
    terms: list[str] = []
    i = 0
    while i < len(words):
        size = next(
            n for n in range(min(longest, len(words) - i), 0, -1) if n == 1 or tuple(stems[i : i + n]) in spelled
        )
        terms.append(" ".join(words[i : i + size]))
        i += size
    return list(dict.fromkeys(terms))


def _graph_terms(question: str, entities: Iterable[Entity], forms: Mapping[str, Mapping[str, object]]) -> list[str]:
    """Split a question into terms by the names and aliases of some entities, placeholders left out, and term forms.

    @param question (str): the question.
    @param entities (Iterable[Entity]): the entities whose names a run may spell.
    @param forms (Mapping[str, Mapping[str, object]]): the schema term forms by kind.
    @return (list[str]): the distinct terms, in question order.
    """
    terms = _question_terms(question, _graph_names(entities, forms))
    return [*terms, *(g for g in dict.fromkeys(_digit_groups(_fold(question))) if g not in terms)]


def _graph_names(entities: Iterable[Entity], forms: Mapping[str, Mapping[str, object]]) -> list[str]:
    """List the names and aliases of some entities, placeholders left out, and the schema term forms.

    @param entities (Iterable[Entity]): the entities.
    @param forms (Mapping[str, Mapping[str, object]]): the schema term forms by kind.
    @return (list[str]): the names, then the forms.
    """
    names = [n for e in entities if not e.placeholder for n in (e.name, *e.aliases)]
    return [*names, *(f for named in forms.values() for f in named)]


def _term_parts(term: str, explicit: bool) -> tuple[list[str], bool, str]:
    """Split a term into the words an entity name must cover, whether it must match a name exactly, and its folded text.

    @param term (str): the term.
    @param explicit (bool): the caller gave the terms, so stopwords are dropped and a lone letter matches exactly.
    @return (tuple[list[str], bool, str]): the words, the exact flag, and the folded term.
    """
    folded = _plain(term).strip()
    runs = _word_runs(_fold(_unmarked(term)))
    words = [_plain(t) for t in runs if not explicit or t not in _STOPWORDS]
    return words, explicit and (len(folded) == 1 or (bool(runs) and not words)), folded


def _names_match(entity: Entity, words: list[str], exact: bool, folded: str, aliases: bool = True) -> bool:
    """Report whether an entity's name or an alias matches a term split by _term_parts.

    @param entity (Entity): the entity.
    @param words (list[str]): the term's words.
    @param exact (bool): match the folded name exactly instead of by its words.
    @param folded (str): the folded term.
    @param aliases (bool): also match the aliases.
    @return (bool): True when a name matches.
    """
    names = (entity.name, *entity.aliases) if aliases else (entity.name,)
    if exact:
        return any(_plain(n).strip() == folded for n in names)
    figures = _figures(folded)
    groups = _digit_groups(folded)
    numbers = _numbers(folded)
    return bool(words) and any(_covers(words, n, False, figures, groups, numbers) for n in names)


def _term_keys(words: list[str], exact: bool, folded: str) -> list[str]:
    """The index keys an entity must all hold to match a term split by _term_parts; see answer_keys.

    @param words (list[str]): the term's words.
    @param exact (bool): the term matches a name exactly.
    @param folded (str): the folded term.
    @return (list[str]): the keys, none when no entity can match.
    """
    if exact:
        return [f"name:{folded}"]
    return sorted({f"word:{stem(w)}" for w in words})


def answer_keys(names: Iterable[str]) -> set[str]:
    """The index keys of an entity's names, which find every entity a check_answerable term or phrase can match.

    @param names (Iterable[str]): the entity's name and aliases.
    @return (set[str]): its folded names, the stems of their words, their multi-word phrases, and the first character
        pair of each name in an unspaced script.
    """
    keys: set[str] = set()
    for n in names:
        words = _term_words(n)
        phrase = [stem(w) for w in words]
        keys.add(f"name:{_plain(n).strip()}")
        keys.update(f"word:{stem(t)}" for t in _plain_runs(_fold(n)))
        keys.update(f"head:{pair}" for pair in _heads("".join(words))[:1])
        if len(phrase) > 1:
            keys.add(f"phrase:{' '.join(phrase)}")
    return keys


def _date_kind(word: str) -> str:
    """Classify a folded word as a year, a month or weekday name, an ordinal, a short number, or none of them.

    @param word (str): the folded word.
    @return (str): "year", "name", "ordinal", "number", or "".
    """
    for kind, pattern in (("year", _YEAR), ("name", _DAY_NAME), ("ordinal", _ORDINAL), ("number", _SHORT)):
        if pattern.fullmatch(word):
            return kind
    return ""


def _date_words(question: str) -> set[str]:
    """Find the question words that read as a date: a year, or a day or month beside one, maybe across of or the.

    @param question (str): the question.
    @return (set[str]): the date words.
    """
    words = _word_runs(_CLITIC.sub("", _fold(question)))
    kinds = [_date_kind(w) for w in words]
    size = len(words)
    before, after = [""] * size, [""] * size
    for i in range(1, size):
        before[i] = before[i - 1] if words[i - 1] in _DATE_BRIDGE else kinds[i - 1]
        j = size - 1 - i
        after[j] = after[j + 1] if words[j + 1] in _DATE_BRIDGE else kinds[j + 1]
    dated = [
        kind == "year" or bool(_DATE_PARTNERS.get(kind, set()) & {before[i], after[i]}) for i, kind in enumerate(kinds)
    ]
    for i in range(size):
        dated[i] = dated[i] or (
            kinds[i] == "name" and any(0 <= j < size and kinds[j] == "name" and dated[j] for j in (i - 1, i + 1))
        )
    return {w for w, d in zip(words, dated, strict=True) if d}


def _number_spans(text: str) -> list[tuple[int, int, tuple[str, str, str, bool]]]:
    """Find the numbers of a text with their sign, currency mark, and percent mark.

    A - or minus sign counts only right before a digit or a currency mark and not after a letter or digit. A mark is
    folded so $ and US$ read as usd, euro as eur, pound as gbp, and percent as %.

    @param text (str): the text.
    @return (list[tuple[int, int, tuple[str, str, str, bool]]]): each number's start, end, and its sign, currency
        mark, digits as written, and whether a percent mark follows.
    """
    found = []
    for m in _NUMBER.finditer(text.translate(_DASHES).translate(_ASCII_LOWER)):
        before, after = m[2].strip(), (m[4] or "").strip()
        after = _MARK_FOLDS.get(after, after)
        mark = _MARK_FOLDS.get(before, before) or ("" if after == "%" else after)
        found.append((m.start(), m.end(), (m[1], mark, m[3], after == "%")))
    return found


def _numbers(text: str) -> list[tuple[str, str, str, bool]]:
    """List the numbers of a text with their sign and marks; see _number_spans.

    @param text (str): the text.
    @return (list[tuple[str, str, str, bool]]): each number's sign, currency mark, digits, and percent flag.
    """
    return [number for _, _, number in _number_spans(text)]


def _unmarked(text: str) -> str:
    """Blank the currency codes and percent words that numbers carry, so they are not checked as words.

    @param text (str): the text.
    @return (str): the text with those words replaced by spaces.
    """
    for start, end, _ in reversed(_number_spans(text)):
        text = text[:start] + re.sub("[A-Za-z]", " ", text[start:end]) + text[end:]
    return text


def _on_boundary(text: str, piece: str, figures: bool) -> bool:
    """Tell whether a piece occurs in text with no digit right before or after it, nor . or , then a digit if figures.

    @param text (str): the text to search.
    @param piece (str): the digits or digit group, as written.
    @param figures (bool): also refuse a piece inside a number with . or , between digits.
    @return (bool): True when some occurrence sits on piece boundaries.
    """

    def digit(i: int) -> bool:
        return 0 <= i < len(text) and _DIGIT.match(text, i) is not None

    at = text.find(piece)
    while at >= 0:
        end = at + len(piece)
        if not (
            digit(at - 1)
            or digit(end)
            or (
                figures
                and (
                    (text[at - 1 : at] in (".", ",") and digit(at - 2))
                    or (text[end : end + 1] in (".", ",") and digit(end + 1))
                )
            )
        ):
            return True
        at = text.find(piece, at + 1)
    return False


def _holds_numbers(held: Sequence[tuple[str, str, str, bool]], numbers: Iterable[tuple[str, str, str, bool]]) -> bool:
    """Tell whether a text's numbers hold every number of a term with the same sign, and its marks when it has them.

    @param held (Sequence[tuple[str, str, str, bool]]): the text's numbers, from _numbers.
    @param numbers (Iterable[tuple[str, str, str, bool]]): the term's numbers.
    @return (bool): True when each one is held.
    """
    return all(
        any(
            s == sign and (not mark or m == mark) and (p or not percent) and _on_boundary(d, digits, figures=True)
            for s, m, d, p in held
        )
        for sign, mark, digits, percent in numbers
    )


def _digit_groups(text: str) -> list[str]:
    """Find the digit groups joined by -, / or : in folded text, such as a date, a time, or a phone number.

    @param text (str): the folded text.
    @return (list[str]): the groups as written, in order.
    """
    return [m[0] for m in _DIGIT_GROUP.finditer(text.translate(_DASHES))]


def _holds_groups(text: str, groups: Iterable[str]) -> bool:
    """Tell whether folded text holds every digit group as written, on piece boundaries.

    @param text (str): the folded text.
    @param groups (Iterable[str]): the digit groups.
    @return (bool): True when each one occurs.
    """
    text = text.translate(_DASHES)
    return all(_on_boundary(text, g, figures=False) for g in groups)


def _covers(
    words: list[str],
    text: str,
    substring: bool = True,
    figures: frozenset[str] = frozenset(),
    groups: Sequence[str] = (),
    numbers: Sequence[tuple[str, str, str, bool]] = (),
) -> bool:
    """Report whether every term token appears in a text as a token, ignoring a plain plural ending, or, when long
    enough and substring is set, as a substring, every number with . or , between digits appears whole, and every
    number has its sign and marks there.

    @param words (list[str]): the term's content tokens.
    @param text (str): the name, type, or key to match.
    @param substring (bool): also accept a token found inside a longer word.
    @param figures (frozenset[str]): the term's numbers with . or , between digits.
    @param groups (Sequence[str]): the term's digit groups, each of which the text must also hold as written.
    @param numbers (Sequence[tuple[str, str, str, bool]]): the term's numbers with their sign and marks.
    @return (bool): True when the text covers the term.
    """
    folded = _plain(text)
    stems = {stem(t) for t in _plain_runs(_fold(text))}
    return (
        figures <= _figures(folded)
        and _holds_groups(folded, groups)
        and _holds_numbers(_numbers(folded), numbers)
        and all(stem(t) in stems or (substring and _grep_score({t}, folded)) for t in words)
    )


def _phrase(text: str) -> list[str]:
    """Split text into its accent-free words in order, each without a plain plural ending, stopwords kept."""
    return [stem(_plain(w)) for w in _word_runs(_CLITIC.sub("", _fold(text)))]


def _says(form: str, phrases: Mapping[str, list[str]], said: Iterable[list[str]]) -> bool:
    """Report whether a form is no multi-word synonym, or one of the word lists holds all its words side by side."""
    phrase = phrases.get(form)
    return phrase is None or any(
        words[i : i + len(phrase)] == phrase for words in said for i in range(len(words) - len(phrase) + 1)
    )


def _near(start: set[str], adjacency: dict[str, set[str]], hops: int) -> set[str]:
    """Collect the entities at most hops away from a set of entities.

    @param start (set[str]): the entities to walk from.
    @param adjacency (dict[str, set[str]]): the undirected neighbours of each entity.
    @param hops (int): the most hops.
    @return (set[str]): the start entities and every entity reached.
    """
    seen = set(start)
    level = list(start)
    for _ in range(hops):
        if not level:
            break
        following = []
        for node in level:
            for other in adjacency.get(node, ()):
                if other not in seen:
                    seen.add(other)
                    following.append(other)
        level = following
    return seen


def _reaches(
    start: set[str], goal: set[str], adjacency: dict[str, set[str]], depth: int, hubs: Collection[str]
) -> bool:
    """Report whether a path of at most depth hops joins two entity sets without passing through a hub.

    @param start (set[str]): the entities to walk from.
    @param goal (set[str]): the entities to reach.
    @param adjacency (dict[str, set[str]]): the undirected neighbours of each entity.
    @param depth (int): the most hops.
    @param hubs (Collection[str]): entities the path may end at but not pass through.
    @return (bool): True when goal is reachable.
    """
    if start & goal:
        return True
    seen = set(start)
    level = list(start)
    for _ in range(depth):
        if not level:
            break
        following = []
        for node in level:
            if node in hubs and node not in start:
                continue
            for other in adjacency.get(node, ()):
                if other in goal:
                    return True
                if other not in seen:
                    seen.add(other)
                    following.append(other)
        level = following
    return False


def _reach_set(start: set[str], adjacency: dict[str, set[str]], depth: int, hubs: Collection[str]) -> dict[str, int]:
    """Collect the entities at most depth hops from a set of entities, without passing through a hub.

    @param start (set[str]): the entities to walk from.
    @param adjacency (dict[str, set[str]]): the undirected neighbours of each entity.
    @param depth (int): the most hops.
    @param hubs (Collection[str]): entities the walk may end at but not pass through.
    @return (dict[str, int]): the start entities and every entity reached, each with its fewest hops.
    """
    seen = dict.fromkeys(start, 0)
    level = list(start)
    for hop in range(1, depth + 1):
        if not level:
            break
        following = []
        for node in level:
            if node in hubs and node not in start:
                continue
            for other in adjacency.get(node, ()):
                if other not in seen:
                    seen[other] = hop
                    following.append(other)
        level = following
    return seen


def _term_links(
    linked: dict[str, set[str]], adjacency: dict[str, set[str]], depth: int, hubs: Collection[str]
) -> tuple[list[list[str]], list[list[str]], int | None]:
    """List the pairs of terms whose entities do not connect within depth hops, and the pairs only a hub joins.

    @param linked (dict[str, set[str]]): each term's matched entities.
    @param adjacency (dict[str, set[str]]): the undirected neighbours of each entity.
    @param depth (int): the most hops.
    @param hubs (Collection[str]): entities a path may end at but not pass through.
    @return (tuple[list[list[str]], list[list[str]], int | None]): the pairs not joined, the pairs joined only through
        a hub, and the most hops between the entities of two joined terms, or None when no two terms join.
    """
    names = list(linked)
    if len(names) < 2:
        return [], [], None
    free: dict[str, dict[str, int]] = {}
    guarded: dict[str, dict[str, int]] = {}
    reached: dict[tuple[frozenset[str], bool], dict[str, int]] = {}
    for term in names:
        key = frozenset(linked[term])
        free_key = (key, False)
        if free_key not in reached:
            reached[free_key] = _reach_set(linked[term], adjacency, depth, ())
        free[term] = reached[free_key]
        if hubs:
            guarded_key = (key, True)
            if guarded_key not in reached:
                reached[guarded_key] = _reach_set(linked[term], adjacency, depth, hubs)
            guarded[term] = reached[guarded_key]
    hub_only: list[list[str]] = []
    apart: list[list[str]] = []
    hops: int | None = None
    for index, a in enumerate(names):
        for b in names[index + 1 :]:
            if linked[b] & free[a].keys():
                hops = max(hops or 0, min(free[a][eid] for eid in linked[b] if eid in free[a]))
                if hubs and not linked[b] & guarded[a].keys():
                    hub_only.append([a, b])
            else:
                apart.append([a, b])
    return apart, hub_only, hops


def _stored_values(terms: list[str], explicit: bool, entities: Iterable[Entity]) -> dict[str, list[MatchedValue]]:
    """Find the string property values that hold every word of a term.

    @param terms (list[str]): the terms.
    @param explicit (bool): the caller gave the terms; see _term_parts.
    @param entities (Iterable[Entity]): the entities whose properties to read, placeholders left out.
    @return (dict[str, list[MatchedValue]]): each held term's first _VALUE_POOL values, by entity id then property.
    """
    stored = [
        (e.id, key, value, _plain(value))
        for e in sorted(entities, key=lambda e: e.id)
        if not e.placeholder
        for key, value in sorted(e.properties.items())
        if isinstance(value, str)
    ]
    found: dict[str, list[MatchedValue]] = {}
    for term in terms:
        words, exact, folded = _term_parts(term, explicit)
        if not words or exact:
            continue
        marks = _figures(folded), _digit_groups(folded), _numbers(folded)
        starts = [_word_start(w) for w in words]
        held = (r for r in stored if all(s in r[3] for s in starts) and _covers(words, r[2], False, *marks))
        values = [
            MatchedValue(term=term, entity_id=eid, property=key, value=value[:_MAX_VALUE_CHARS])
            for eid, key, value, _ in islice(held, _VALUE_POOL)
        ]
        if values:
            found[term] = values
    return found


def _word_start(word: str) -> str:
    """Give the start that a word's singular and plural share, so folded text holding either form contains it.

    @param word (str): the folded word.
    @return (str): the shared start.
    """
    single = stem(word)
    return single[:-2] if single.endswith("is") else single.removesuffix("y")


def _spellings(terms: list[str], explicit: bool) -> list[list[str]]:
    """Give the word starts of some terms, all of which any text holding the term contains.

    @param terms (list[str]): the terms.
    @param explicit (bool): the caller gave the terms; see _term_parts.
    @return (list[list[str]]): the starts of each term's words, terms that match only whole names left out.
    """
    parts = [_term_parts(t, explicit) for t in terms]
    return [[_word_start(w) for w in words] for words, exact, _ in parts if words and not exact]


def holds_spelling(spellings: list[list[str]], held: str) -> bool:
    """Report whether an entity's stored properties hold every spelling of some list.

    @param spellings (list[list[str]]): the word starts of each term, from _spellings.
    @param held (str): the properties as stored JSON.
    @return (bool): True when they may hold a term, or do not parse; the caller checks the words.
    """
    try:
        text = _plain(json.dumps(json.loads(held), ensure_ascii=False)) if "\\u" in held else held.lower()
    except ValueError:
        return True
    return any(all(s in text for s in words) for words in spellings)


def _ambiguity(term: str, folded: str, entities: list[Entity]) -> TermAmbiguity | None:
    """List the entities a term could mean, when no single one bears it as its whole name or alias.

    @param term (str): the term.
    @param folded (str): the folded term.
    @param entities (list[Entity]): the entities the term matches.
    @return (TermAmbiguity | None): the entities sharing the whole name, else all of them, or None for fewer than two.
    """
    exact = [e for e in entities if any(_plain(n).strip() == folded for n in (e.name, *e.aliases))]
    rivals = sorted(exact or entities, key=lambda e: e.id)
    if len(rivals) < 2:
        return None
    shown = [AmbiguousEntity(id=e.id, name=e.name, type=e.type) for e in rivals[:_MAX_MATCHES]]
    return TermAmbiguity(term=term, count=len(rivals), entities=shown)


def _missing_information(
    coverage: list[TermCoverage],
    apart: list[list[str]],
    hub_only: list[list[str]],
    shared: bool,
    later: Collection[str] = (),
) -> list[MissingInformation]:
    """Say what keeps a question from being answerable: one entry per term, pair, or set of terms at fault.

    @param coverage (list[TermCoverage]): the coverage of each term.
    @param apart (list[list[str]]): the pairs of terms whose entities do not connect.
    @param hub_only (list[list[str]]): the pairs joined only through a hub.
    @param shared (bool): one passage covers every term passages cover.
    @param later (Collection[str]): the missing terms that name an entity stored after the time read.
    @return (list[MissingInformation]): the entries, none when the verdict is answerable.
    """
    if not coverage:
        return [MissingInformation(reason="no_terms")]
    out = [
        MissingInformation(
            reason="schema_only" if c.status == "schema_only" else "stored_later" if c.term in later else "not_stored",
            terms=[c.term],
        )
        for c in coverage
        if c.status in ("schema_only", "missing")
    ]
    out += [MissingInformation(reason="not_connected", terms=pair) for pair in apart]
    out += [MissingInformation(reason="hub_only", terms=pair) for pair in hub_only]
    if not shared:
        quoted = [c.term for c in coverage if c.status == "passage"]
        out.append(MissingInformation(reason="no_shared_passage", terms=quoted))
    return out


def answerability(
    question: str,
    terms: list[str] | None,
    entities: list[Entity],
    relations: list[Relation],
    keys: Iterable[str],
    schema: Schema | None,
    depth: int,
    passages: Mapping[str, str] | None = None,
    types: tuple[Collection[str], Collection[str]] | None = None,
    has_decisions: bool = False,
    values: Mapping[str, list[MatchedValue]] | None = None,
    later: Collection[Entity] = (),
) -> AnswerabilityReport:
    """Judge whether a graph holds what a question asks about, by lexical matching only.

    @param question (str): the question.
    @param terms (list[str] | None): the terms to check, or None to take them from the question.
    @param entities (list[Entity]): the entities to match; a placeholder never matches, since no source gave its
        name or type.
    @param relations (list[Relation]): the relations to match and walk.
    @param keys (Iterable[str]): the property and preference keys to match.
    @param schema (Schema | None): its entity types, definitions, and relation types match too.
    @param depth (int): the most hops between matched entities.
    @param passages (Mapping[str, str] | None): quotable passage texts and their chunk ids; a term no graph record
        covers is covered when one passage holds all its words, and the terms so covered connect when one passage
        covers them all.
    @param types (tuple[Collection[str], Collection[str]] | None): every stored entity type, placeholders left out,
        and every current relation type, or None to take them from entities and relations; given them, entities
        need only hold every entity a term can match, and relations every one within depth - 1 hops of those.
    @param has_decisions (bool): whether the namespace has a decision visible at the requested time.
    @param values (Mapping[str, list[MatchedValue]] | None): the stored values holding each term, from _stored_values;
        they cover a term nothing else does, and the entities that hold them must connect as matched entities do.
    @param later (Collection[Entity]): the entities stored after the time read; their names still make one term, which
        is missing as stored_later.
    @return (AnswerabilityReport): the coverage of each term, the connectivity, what is missing, and the verdict.
    """
    entities = [e for e in entities if not e.placeholder]
    later = [e for e in later if not e.placeholder]
    definitions = definition_index(schema)
    forms = schema_forms(schema, definitions)
    phrases = relation_phrases(schema, _phrase)
    spoken = _phrase(question)
    explicit = terms is not None
    if terms is None:
        terms = _graph_terms(question, [*entities, *later], forms)
    dates = set() if explicit else _date_words(question)
    soft = set() if explicit else _soft_words(question)
    entity_types, relation_types = types or ({e.type for e in entities}, {r.type for r in relations})
    held = grounded_terms(schema, entity_types, relation_types)
    type_names = set(entity_types) | {e.name for e in (schema.entities if schema is not None else ())}
    kinds: tuple[tuple[str, dict[str, list[tuple[str, bool]]]], ...] = (
        ("type", {**{t: [(t, False)] for t in entity_types}, **forms["type"]}),
        ("definition", forms["definition"]),
        ("relation", {**{t: [(t, False)] for t in relation_types}, **forms["relation"]}),
        ("property", {k: [(k, False)] for k in keys}),
    )
    matched: dict[str, tuple[list[str], bool, set[str]]] = {}
    linked: dict[str, set[str]] = {}
    by_name: dict[str, bool] = {}
    ambiguities: list[TermAmbiguity] = []
    for term in terms:
        words, exact, folded = _term_parts(term, explicit)
        named_by = [e for e in entities if _names_match(e, words, exact, folded)]
        found = {e.id for e in named_by}
        by_name[term] = any(_names_match(e, words, exact, folded, aliases=False) for e in named_by)
        ambiguity = _ambiguity(term, folded, named_by)
        if ambiguity is not None:
            ambiguities.append(ambiguity)
        matched[term] = (words, exact, found)
        if found:
            linked[term] = found
    passages, values = passages or {}, values or {}
    anchors = [_stems(g for w in matched[t][0] for g in _grams(w)) for t in linked]
    said = {text: _quoted_stems(text) for text in passages}
    said = {text: stems for text, stems in said.items() if not anchors or any(_holds(a, stems, text) for a in anchors)}
    kinds = (*kinds, ("passage", {text: [(passages[text], False)] for text in said}))
    adjacency: dict[str, set[str]] = {}
    degree: dict[str, int] = {}
    for r in relations:
        adjacency.setdefault(r.from_entity, set()).add(r.to_entity)
        adjacency.setdefault(r.to_entity, set()).add(r.from_entity)
        for eid in {r.from_entity, r.to_entity}:
            degree[eid] = degree.get(eid, 0) + 1
    hubs = {eid for eid, n in degree.items() if n >= HUB_DEGREE}
    stored = held["relation"]
    if linked:
        around = _near(set().union(*linked.values()), adjacency, depth - 1)
        near = (r.type for r in relations if r.from_entity in around or r.to_entity in around)
        held["relation"] = grounded_terms(schema, (), near)["relation"]
    coverage: list[TermCoverage] = []
    quoted: list[set[str]] = []
    owners_of: dict[str, set[str]] = {}
    for term in terms:
        words, exact, found = matched[term]
        if not found and term in soft:
            continue
        groups = _digit_groups(_plain(term))
        status, certified = "entity" if found else "missing", False
        if not found and not exact:
            figures = _figures(_plain(term))
            numbers = _numbers(_plain(term))
            declared: list[tuple[str, bool]] = []
            stems = _stems(_tokens(question) | _tokens(term))
            need = _stems(g for w in words for g in _grams(w))
            heard = (spoken, _phrase(term))
            typed = [_TYPE_PLURALS.get(w, w) for w in words]
            for kind, named in kinds:
                spoken_as = [words, typed] if kind == "type" and typed != words else [words]
                if kind == "passage" and has_decisions and len(words) == 1 and stem(words[0]) in _DECISION_TERMS:
                    status, found = "type", {"Decision"}
                    break
                covered = [
                    form
                    for form in named
                    if words
                    and (
                        _holds(need, said[form], form)
                        and figures <= _figures(_plain(form))
                        and _holds_groups(_plain(form), groups)
                        and _holds_numbers(_numbers(_plain(form)), numbers)
                        if kind == "passage"
                        else any(_covers(ws, form, True, figures, groups, numbers) for ws in spoken_as)
                        and (kind != "relation" or _says(form, phrases, heard))
                        if kind != "type" or form in type_names
                        else any(_covers(ws, form, False, figures, groups, numbers) for ws in spoken_as)
                        and spells(form, stems, _tokens)
                    )
                ]
                hits = [hit for form in covered for hit in named[form]]
                if kind == "definition":
                    live = [
                        (name, definitions.certified[name])
                        for form in covered
                        for name, owners in definitions.owners[form].items()
                        if any(owner in held["type"] for owner in owners)
                    ]
                else:
                    live = [(t, c) for t, c in hits if kind not in held or t in held[kind]]
                if live:
                    status, found, certified = kind, {t for t, _ in live}, any(c for _, c in live)
                    break
                declared = declared or [(t, c) for t, c in hits if kind != "relation" or t not in stored]
            if status == "missing" and term in values:
                status, found = "value", {v.entity_id for v in values[term]}
                owners_of[term] = found
            if status == "missing" and declared:
                status, found, certified = "schema_only", {t for t, _ in declared}, any(c for _, c in declared)
        if status == "missing" and term in dates:
            continue
        if status == "passage":
            quoted.append(found)
        named = ("name" if by_name[term] else "alias") if status == "entity" else None
        coverage.append(
            TermCoverage(
                term=term, status=status, matches=sorted(found)[:_MAX_MATCHES], certified=certified, matched=named
            )
        )
    joining = {term: linked.get(term) or owners_of[term] for term in terms if term in linked or term in owners_of}
    apart, hub_only, hops = _term_links(joining, adjacency, depth, hubs)
    missing = [c.term for c in coverage if c.status in ("schema_only", "missing")]
    shared = not quoted or bool(set.intersection(*quoted))
    connected = not apart and shared
    hidden = {t for t in missing if any(_names_match(e, *_term_parts(t, explicit)) for e in later)}
    if len(missing) == len(coverage):
        verdict = "not_answerable"
    elif missing:
        verdict = "partial"
    elif not connected or hub_only:
        verdict = "uncertain"
    else:
        verdict = "answerable"
    return AnswerabilityReport(
        question=question,
        verdict=verdict,
        terms=coverage,
        missing=missing,
        connected=connected,
        hops=hops,
        hub_only=hub_only,
        matched_values=[v for term in terms for v in values.get(term, [])[:_MAX_MATCHES]],
        missing_information=_missing_information(coverage, apart, hub_only, shared, hidden),
        ambiguities=ambiguities,
    )


async def _answer_walk(graph: SelfGraph, ns: str, level: list[str], depth: int) -> dict[str, Relation]:
    """Read the current relations within depth - 1 hops of some entities.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace.
    @param level (list[str]): the entity ids to start from, sorted.
    @param depth (int): the most hops between matched entities.
    @return (dict[str, Relation]): the relations by id.
    """
    seen, walked = set(level), {}
    for _ in range(depth):
        adjacent = await _neighbors(graph, ns, level)
        walked.update((r.id, r) for rels in adjacent.values() for r in rels)
        level = sorted({o for rels in adjacent.values() for r in rels for o in (r.from_entity, r.to_entity)} - seen)
        seen.update(level)
    return walked


async def _answer_reads(
    graph: SelfGraph, ns: str, question: str, terms: list[str] | None, depth: int, index: _AnswerIndex
) -> tuple[list[Entity], list[Relation], tuple[set[str], set[str]], list[str]]:
    """Read only what answerability needs through an answer_keys index, for the same report as a full scan.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace.
    @param question (str): the question.
    @param terms (list[str] | None): the terms to check, or None to take them from the question.
    @param depth (int): the most hops between matched entities.
    @param index (_AnswerIndex): the entities holding any, or every, of some keys, and the namespace's vocabulary.
    @return (tuple[list[Entity], list[Relation], tuple[set[str], set[str]], list[str]]): the entities a term can
        match, the current relations within depth - 1 hops of the matched ones, the stored entity and relation types,
        and the property keys.
    """
    candidates, read_vocabulary, _ = index
    found: dict[str, Entity] = {}

    async def fetch(keys: list[str], every: bool) -> None:
        """Add the entities holding any, or every, of some index keys.

        @param keys (list[str]): the keys.
        @param every (bool): require every key.
        @return (None): nothing.
        """
        found.update((e.id, e) for e in await candidates(keys, every))

    explicit = terms is not None
    if terms is None:
        forms = schema_forms(graph.schema, definition_index(graph.schema))
        heads = {f"head:{pair}" for w in _term_words(question) for pair in _heads(w)}
        if heads:
            await fetch(sorted(heads), False)
        stems = [stem(w) for w in _question_words(question, _graph_names(found.values(), forms))]
        runs = {f"phrase:{' '.join(stems[i:j])}" for i in range(len(stems)) for j in range(i + 2, len(stems) + 1)}
        await fetch(sorted(runs), False)
        terms = _graph_terms(question, found.values(), forms)
    parts = [_term_parts(t, explicit) for t in terms]
    for keys in dict.fromkeys(tuple(_term_keys(*part)) for part in parts):
        if keys:
            await fetch(list(keys), True)
    entities = [found[eid] for eid in sorted(found)]
    level = sorted({e.id for e in entities if not e.placeholder and any(_names_match(e, *p) for p in parts)})
    walked = await _answer_walk(graph, ns, level, depth)
    vocabulary = await read_vocabulary()
    types = {t for t, placeholder in vocabulary["types"] if not placeholder}, set(vocabulary["relation_types"])
    return entities, [walked[rid] for rid in sorted(walked)], types, vocabulary["keys"]


async def _answer_index(graph: SelfGraph, ns: str) -> _AnswerIndex | None:
    """The answer-key reads of a namespace: the store's own, or an in-process index kept until its write token changes.

    The in-process index is built from the seed index's entities and one read of the current relations.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace.
    @return (_AnswerIndex | None): the candidate, vocabulary, and property value reads, or None when neither the
        store nor the seed index has them.
    """
    store: Any = graph.store
    if getattr(store, "answer_candidates", None) is not None:

        async def stored(keys: list[str], every: bool) -> list[Entity]:
            """Read the entities holding any, or every, of some keys from the store.

            @param keys (list[str]): the keys.
            @param every (bool): require every key.
            @return (list[Entity]): the entities.
            """
            return list(map(decode_entity, await store.answer_candidates(ns, keys, every)))

        async def stored_holders(spellings: list[list[str]]) -> list[Entity]:
            """Read the entities whose properties may hold every spelling of some list, or every entity.

            @param spellings (list[list[str]]): the word starts of each term, from _spellings.
            @return (list[Entity]): the entities.
            """
            if getattr(store, "value_candidates", None) is None:
                return await scan_entities(store, ns)
            return list(map(decode_entity, await store.value_candidates(ns, spellings)))

        return stored, partial(store.answer_vocabulary, ns), stored_holders
    entries = await _seed_index(graph, ns)
    if entries is None:
        return None
    token = graph._seed_index[ns][0]
    held = graph._answer_index.get(ns)
    if held is None or held[0] != token:
        held = token, await _answer_keys_of(graph, ns, [entry[0] for entry in entries])
        graph._answer_index[ns] = held
    owners, vocabulary = held[1]

    async def cached(keys: list[str], every: bool) -> list[Entity]:
        """Give the indexed entities holding any, or every, of some keys.

        @param keys (list[str]): the keys.
        @param every (bool): require every key.
        @return (list[Entity]): the entities.
        """
        found = [owners.get(key, {}) for key in dict.fromkeys(keys)]
        if not found:
            return []
        ids = set.intersection(*map(set, found)) if every else set().union(*found)
        merged = {eid: e for owned in found for eid, e in owned.items()}
        return [merged[eid] for eid in sorted(ids)]

    async def vocabulary_of() -> dict[str, list]:
        """Give the namespace's vocabulary.

        @return (dict[str, list]): types, relation_types, and keys, as answer_vocabulary reads them.
        """
        return vocabulary

    async def holders(spellings: list[list[str]]) -> list[Entity]:
        """Give the indexed entities whose text holds every spelling of some list.

        @param spellings (list[list[str]]): the word starts of each term, from _spellings.
        @return (list[Entity]): the entities.
        """
        return [e for e, folded, *_ in entries if any(all(s in folded for s in words) for words in spellings)]

    return cached, vocabulary_of, holders


async def _answer_keys_of(
    graph: SelfGraph, ns: str, entities: list[Entity]
) -> tuple[dict[str, dict[str, Entity]], dict[str, list]]:
    """Index some entities by their answer keys, and read the vocabulary answer_vocabulary gives, with the relations.

    @param graph (SelfGraph): the open graph.
    @param ns (str): the namespace.
    @param entities (list[Entity]): every entity in the namespace.
    @return (tuple[dict[str, dict[str, Entity]], dict[str, list]]): the entities holding each key by id, and the
        entity types with their placeholder flag, the current relation types, and the property keys.
    """
    owners: dict[str, dict[str, Entity]] = {}
    for e in entities:
        for key in answer_keys([e.name, *e.aliases]):
            owners.setdefault(key, {})[e.id] = e
    relations = await scan_relations(graph.store, ns)
    vocabulary = {
        "types": list(dict.fromkeys((e.type, e.placeholder) for e in entities)),
        "relation_types": list(dict.fromkeys(r.type for r in relations)),
        "keys": list(dict.fromkeys(k for item in (*entities, *relations) for k in item.properties)),
    }
    return owners, vocabulary


_MAX_TYPO_WORD = 40
_LETTER = LazyPattern(f"[{LETTER_CLASS}]")


def _edits(word: str) -> set[str]:
    """The stems of the words one deleted, swapped, changed, or added letter away from a word, trying the letters of its
    own alphabet.

    @param word (str): the folded word.
    @return (set[str]): the stems, the word's own left out.
    """
    letters = set("abcdefghijklmnopqrstuvwxyz") | set(word)
    for start in {ord(c) & ~127 for c in word if not c.isascii() and not _UNSPACED.match(c)}:
        letters.update(c for c in map(chr, range(start, start + 128)) if _LETTER.match(c) and _plain(c) == c)
    splits = [(word[:i], word[i:]) for i in range(len(word) + 1)]
    words = {a + b[1:] for a, b in splits if b} | {a + b[1] + b[0] + b[2:] for a, b in splits if len(b) > 1}
    words |= {a + c + b[1:] for a, b in splits if b for c in letters} | {a + c + b for a, b in splits for c in letters}
    return {stem(w) for w in words} - {stem(word)}


async def check_answerable(
    graph: SelfGraph, question: str, *, terms: list[str] | None, as_of: AsOf | None, depth: int
) -> AnswerabilityReport:
    """Read the namespace and judge whether it holds what a question asks about; see answerability.

    A store with a seed_candidates read is judged, when as_of is None, over the entities the question names and
    those within depth hops of them, and the report has truncated set to true. Any other store is judged, when as_of
    is None, from what _answer_reads reads through _answer_index, for the same report as a full read. A term no graph
    record covers is then looked for in the quotable source passages, as retrieve quotes them, and in the title,
    summary, and rationale of each decision retrieve can show, which counts as a passage with the decision's id, and
    last in the string property values of the entities: all of them, or those already read on a store with a
    seed_candidates read.

    @param graph (SelfGraph): the open graph to read.
    @param question (str): the question.
    @param terms (list[str] | None): the terms to check, or None to take them from the question.
    @param as_of (AsOf | None): judge the graph as it stood at this time, or None for now.
    @param depth (int): the most hops between matched entities.
    @return (AnswerabilityReport): the coverage of each term, the connectivity, and the verdict.
    """
    ns = graph.namespace
    asked = _ops.explicit(as_of)
    seeded = asked is None and getattr(graph.store, "seed_candidates", None) is not None
    index = await _answer_index(graph, ns) if as_of is None and not seeded else None
    indexed = index is not None
    types, later = None, []
    if seeded:
        found, _, _ = await _seed(graph, ns, " ".join([question, *(terms or [])]), _MAX_POOL, "bm25", None, None)
        seed_ids = [e.id for e, _ in found]
        dist, relations, *_ = await _traverse(
            graph, ns, seed_ids, "bfs", depth, _MAX_POOL, _MAX_POOL, as_of, detect_hubs=False
        )
        known = {e.id: e for e, _ in found}
        await _load(graph, ns, known, dist)
        entities = [known[eid] for eid in dist if eid in known]
    elif index is not None:
        entities, relations, types, keys = await _answer_reads(graph, ns, question, terms, depth, index)
    else:
        entities = await scan_entities(graph.store, ns)
    preferences = await _ops.preferences_as_of(graph.store, ns, as_of)
    if asked is None:
        if not seeded and not indexed:
            relations = await scan_relations(graph.store, ns, as_of)
    else:
        relations = await _ops.relations_as_of(graph.store, ns, asked)
        visible = await _visible_at(graph, ns, entities, asked, preferences)
        later = [e for e in entities if e.id not in visible]
        entities = await _ops.entities_as_of(graph.store, ns, [e for e in entities if e.id in visible], asked)
    if not indexed:
        keys = [k for item in (*entities, *relations) for k in item.properties]
    keys = [*keys, *(p.key for p in preferences)]
    report = answerability(question, terms, entities, relations, keys, graph.schema, depth, types=types, later=later)
    if report.missing:
        hits = await _passage_hits(graph, ns, _tokens(" ".join(report.missing)), sys.maxsize, as_of)
        passages = {_quoted(h.passage.section, h.passage.text): h.id for h in hits if h.passage is not None}
        decisions = await _decisions_at(graph, ns, as_of)
        if asked is not None:
            decisions = await _visible_decisions(graph, ns, {}, decisions, asked, preferences)
        passages.update((_decision_text(d), d.id) for d in decisions)
        explicit = terms is not None
        holders = entities if index is None else await index[2](_spellings(report.missing, explicit))
        values = _stored_values(report.missing, explicit, holders)
        if indexed and len(values) > 1:
            owners = sorted({v.entity_id for held in values.values() for v in held})
            walked = {r.id: r for r in relations} | await _answer_walk(graph, ns, owners, depth)
            relations = [walked[rid] for rid in sorted(walked)]
        report = answerability(
            question,
            terms,
            entities,
            relations,
            keys,
            graph.schema,
            depth,
            passages,
            types,
            has_decisions=bool(decisions),
            values=values,
            later=later,
        )
    if (
        report.verdict == "not_answerable"
        and report.missing
        and await _empty_reason(graph.store, ns, "") == "empty_graph"
    ):
        report.missing_information = [MissingInformation(reason="empty_graph", terms=report.missing)]
    close = {
        info.terms[0]: _edits(_plain(info.terms[0]))
        for info in report.missing_information
        if info.reason == "not_stored" and not seeded and 2 < len(info.terms[0]) <= _MAX_TYPO_WORD
        if all(map(_LETTER.match, info.terms[0]))
    }
    if close:
        near = set().union(*close.values())
        held = entities if index is None else await index[0](sorted(f"word:{w}" for w in near), False)
        named: dict[str, tuple[str, str]] = {}
        for e in held:
            for w in () if e.placeholder else map(stem, _plain_runs(_fold(e.name))):
                named[w] = min(named.get(w, (e.id, e.name)), (e.id, e.name))
        for info in report.missing_information:
            if info.reason == "not_stored" and info.terms[0] in close:
                info.suggestion = min((named[w] for w in close[info.terms[0]] if w in named), default=("", None))[1]
    report.truncated = seeded
    return report
