from __future__ import annotations

import math
import re
from collections.abc import Iterator, Mapping, Sequence
from typing import TypedDict

from typing_extensions import NotRequired

from ._marks import MARK_CLASS
from ._unicode import DECIMAL_CLASS, LETTER_CLASS, WORD_CLASS, LazyPattern
from .errors import ValidationError
from .ids import _FORMAT, _word_runs, normalize_text, type_name
from .models import CitationReport, ContextEvidence, RetrievalResult, UnsupportedSentence
from .retrieval import (
    _CLITIC,
    _DASHES,
    _DIGIT,
    _DIGIT_GROUP,
    _FILLER,
    _FOREIGN_WORDS,
    _FUNCTION,
    _IRREGULAR,
    _STOPWORDS,
    _UNSPACED,
    _digit_groups,
    _figure_runs,
    _fold,
    _holds_numbers,
    _number_spans,
    _numbers,
    _on_boundary,
    _unmarked,
)
from .terms import stem

__all__ = ["CitationEvidence", "check_citations"]

_CITE = r"\^?(?:[0-9]{1,3}\s*[-\u2013]\s*[0-9]{1,3}|[0-9]+)"
_MARKER = rf"(?:\[\s*{_CITE}(?:\s*,\s*{_CITE})*\s*\]|\u3010\s*{_CITE}(?:\s*,\s*{_CITE})*\s*\u3011)"
_MARKERS = re.compile(_MARKER)
_RANGE = re.compile(r"([0-9]+)(?:\s*[-\u2013]\s*([0-9]+))?")
_SENTENCE_END = re.compile(
    rf"""(?<![.!?])([.!?]+)["”'’)»]?((?:\s*{_MARKER})*)(?=\s+(\S)|$)|[。！？]+[”’」』）]*(?:\s*{_MARKER})*"""
)
_ABBREV_TAIL = 64
_ABBREV = LazyPattern(
    rf"(?:^|[^{WORD_CLASS}.])"
    rf"(?:(?:[A-Z]\.){{2,}}|(?:e\.g|i\.e|Corp|Inc|Co|Ltd|Plc|No|Nos|vs|Dr|Mr|Mrs|Ms|Prof|Fig|Rev|Sec|Art|Dept|Est|Approx|Jr|Sr|Ph\.D|et\s+al)\.)$"
)
_ENDING = LazyPattern(f"(?i){_CLITIC._source}")
_SPLIT = LazyPattern(f"(?i){_IRREGULAR._source}")
_ELISION = LazyPattern(rf"(?i)(?<![{WORD_CLASS}])(?:l|d|s|qu|j|n|c)['’ʼ](?=[{LETTER_CLASS}])")
_COMMON = _STOPWORDS | _FILLER | _FUNCTION
_FOREIGN = frozenset(map(_fold, _FOREIGN_WORDS))
_NAMES = frozenset({"al", "dal", "ed", "nas", "y"})
_NEGATION = LazyPattern(
    rf"(?i)(?<![{WORD_CLASS}])(?:no|not|never|none|nothing|neither|nor|cannot)(?![{WORD_CLASS}])|n['’ʼ]t(?![{WORD_CLASS}])"
)
_REFUSAL = (
    frozenset({"answer", "available", "certain", "contain", "context", "data", "detail", "enough", "evidence"})
    | frozenset({"find", "found", "given", "graph", "information", "know", "known", "mention", "mentioned"})
    | frozenset({"provide", "provided", "record", "say", "said", "show", "shown", "source", "specified", "state"})
    | frozenset({"stated", "sure", "unclear", "unknown", "cannot", "never", "none", "nothing", "neither"})
)
_LINKING = (
    frozenset({"accordingly", "additionally", "because", "consequently", "furthermore", "hence", "however"})
    | frozenset({"indeed", "meanwhile", "moreover", "nevertheless", "nonetheless", "therefore", "thus"})
    | frozenset({"across", "among", "during", "into", "onto", "through", "throughout", "toward", "towards"})
    | frozenset({"under", "upon", "via", "within"})
)
_BAD_EVIDENCE = "evidence must be a retrieve result or a list of {n, kind, id, text} records"
_NO_EVIDENCE = "evidence holds no numbered records; check against the result of a numbered retrieve"


class _CitationRecord(TypedDict):
    n: int
    text: str
    kind: NotRequired[str]
    id: NotRequired[str]


CitationEvidence = RetrievalResult | Mapping[str, object] | Sequence[ContextEvidence | _CitationRecord] | None


def _evidence_texts(evidence: object) -> dict[int, tuple[bool, str]]:
    """Read numbered evidence from a retrieve result, its JSON, or its evidence list.

    @param evidence (object): a RetrievalResult, a result as a mapping, or a list of evidence records.
    @return (dict[int, tuple[bool, str]]): whether each record is an entity record, and its text, by its number.
    """
    if isinstance(evidence, RetrievalResult | Mapping):
        evidence = evidence.evidence if isinstance(evidence, RetrievalResult) else evidence.get("evidence")
    if evidence is None or (isinstance(evidence, list | tuple) and not evidence):
        raise ValidationError(_NO_EVIDENCE, field="evidence")
    if not isinstance(evidence, list | tuple):
        raise ValidationError(_BAD_EVIDENCE, field="evidence")
    texts: dict[int, tuple[bool, str]] = {}
    for record in evidence:
        if isinstance(record, ContextEvidence):
            record = record.model_dump()
        n, text = (record.get("n"), record.get("text")) if isinstance(record, Mapping) else (None, None)
        if isinstance(n, float) and math.isfinite(n) and n.is_integer():
            n = int(n)
        if isinstance(n, bool) or not isinstance(n, int) or not isinstance(text, str):
            raise ValidationError(_BAD_EVIDENCE, field="evidence")
        if n in texts:
            raise ValidationError(
                f"evidence has more than one record numbered {n}; give each record its own number, "
                "as a numbered retrieve does",
                field="evidence",
            )
        texts[n] = (record.get("kind") == "entity", text)
    return texts


def _sentences(answer: str) -> Iterator[str]:
    """Split an answer into sentences at line breaks, and after ., !, ?, 。, ！, or ？ and any closing marks or markers.

    @param answer (str): the answer text.
    @return (Iterator[str]): each sentence, stripped, in order; empty ones included.
    """
    for line in re.split(r"\r\n|[\n\r]", answer):
        line = line.strip()
        start = 0
        for end in _SENTENCE_END.finditer(line):
            punctuation, markers, following = end.groups(default="")
            if (
                punctuation == "."
                and not markers
                and (following.islower() or following.isdecimal())
                and _ABBREV.search(line, max(start, end.end(1) - _ABBREV_TAIL), end.end(1))
            ):
                continue
            yield line[start : end.end()].strip()
            start = end.end()
        yield line[start:].strip()


def _is_common(word: str, first: bool) -> bool:
    """Tell whether a word carries no content a record must hold.

    A French, Spanish, Italian, Portuguese, or German function word, or an English discourse marker or plain
    preposition, counts in lowercase, or as a capitalized first word that is not also a name, so the acronym UN, the
    name Ed, and the name Indeed in mid-sentence stay content while un, ed, and indeed do not.

    @param word (str): the word as written.
    @param first (bool): True when the word opens its sentence.
    @return (bool): True when the word is common.
    """
    folded = _fold(word)
    if folded in _COMMON:
        return True
    if folded not in _FOREIGN and folded not in _LINKING:
        return False
    return word == word.lower() or (first and word[1:] == word[1:].lower() and folded not in _NAMES)


def _joint(m: re.Match[str]) -> str:
    """The mark that keeps the digits before a superscript, subscript, or fraction apart from it.

    @param m (re.Match[str]): the _RAISED match.
    @return (str): ^ before a superscript, ~ before a subscript, and a space before a fraction.
    """
    return "^" if m[1] else "~" if m[2] else " "


def _fold_evidence(text: str) -> str:
    """Fold an evidence text, with a mark before a superscript, subscript, or fraction that follows a digit.

    @param text (str): the evidence text.
    @return (str): the folded text, where 10² reads as 10^2 and not as 102, and 1½ as 1 1/2.
    """
    return _fold(_RAISED.sub(_joint, text))


def _folded(text: str) -> tuple[str, list[tuple[int, int]]]:
    """Fold a sentence like the evidence, and keep where each folded character was written.

    @param text (str): the sentence.
    @return (tuple[str, list[tuple[int, int]]]): the folded text; and for each of its characters the start and end of
        the text it folds from.
    """
    pieces: list[str] = []
    spans: list[tuple[int, int]] = []
    for m in _CLUSTER.finditer(text):
        raised = _RAISED.match(text, m.start())
        piece = (_joint(raised) if raised else "") + _fold(m[0])
        pieces.append(piece)
        spans += [m.span()] * len(piece)
    return "".join(pieces), spans


def _blank(m: re.Match[str]) -> str:
    """Replace a match with as many spaces, so the text after it keeps its place.

    @param m (re.Match[str]): the match.
    @return (str): the spaces.
    """
    return " " * len(m[0])


def _terms(sentence: str) -> list[tuple[str, str | tuple[str, str, str, bool]]]:
    """The words of a sentence a citation must support: every word that is not a common word, and every number.

    A currency code or percent word that a number carries is checked with the number, not as a word. Terms are read
    from the text folded like the evidence, so a full-width digit, separator, sign, or mark counts as its plain form.

    @param sentence (str): the sentence, markers included.
    @return (list[tuple[str, str | tuple[str, str, str, bool]]]): the distinct terms, each as written with its key: a
        word and its folded stem, then a folded digit group such as a date or a time, then a number with a
        superscript, subscript, or fraction as one folded term, then a number's sign and marks.
    """
    text = normalize_text(_MARKERS.sub(" ", sentence))
    folded, spans = _folded(text)
    found: dict[tuple[str, str | tuple[str, str, str, bool]], None] = {}
    at = 0
    bare = _ELISION.sub(_blank, _ENDING.sub(_blank, _SPLIT.sub(_blank, _unmarked(folded))))
    for i, run in enumerate(_figure_runs(bare)):
        start = bare.index(run[0], at)
        for char in run:
            at = bare.index(char, at) + 1
        word = _FORMAT.sub("", text[spans[start][0] : spans[at - 1][1]])
        if _DIGIT.search(run) or not _is_common(word, i == 0):
            found[word, stem(_fold(run))] = None
    for m in _DIGIT_GROUP.finditer(folded.translate(_DASHES)):
        found[text[spans[m.start()][0] : spans[m.end() - 1][1]], m[0]] = None
    for m in _RAISED_NUMBER.finditer(text):
        found[m[0], _fold_evidence(m[0]).translate(_PLAIN)] = None
    for start, end, number in _number_spans(folded):
        found[text[spans[start][0] : spans[end - 1][1]], number] = None
    return list(found)


def _whole(stretch: str) -> re.Pattern[str]:
    """Match a digit or Latin stretch only where no letter or digit touches it on either side.

    @param stretch (str): the folded stretch.
    @return (re.Pattern[str]): the bounded pattern.
    """
    return re.compile(rf"(?<![0-9A-Za-z]){re.escape(stretch)}(?![0-9A-Za-z])")


_SUPERSCRIPT, _SUBSCRIPT, _FRACTION = r"\xb2\xb3\xb9\u2070-\u207f", r"\u2080-\u208e", r"\xbc-\xbe\u2150-\u215f\u2189"
_SEPARATOR = r".,\ufe50\ufe52\uff0c\uff0e"
_RAISED = LazyPattern(rf"(?<=[{DECIMAL_CLASS}])(?=([{_SUPERSCRIPT}])|([{_SUBSCRIPT}])|[{_FRACTION}])")
_RAISED_NUMBER = LazyPattern(
    rf"(?<![{DECIMAL_CLASS}{_SUPERSCRIPT}{_SUBSCRIPT}{_FRACTION}])[{DECIMAL_CLASS}]+(?:[{_SEPARATOR}][{DECIMAL_CLASS}]+)*"
    rf"[{_SUPERSCRIPT}{_SUBSCRIPT}{_FRACTION}]+(?![{DECIMAL_CLASS}{_SUPERSCRIPT}{_SUBSCRIPT}{_FRACTION}])"
)
_JOINT = re.compile("[ ^~]")
_PLAIN = {**_DASHES, 0x2044: "/"}
_CLUSTER = LazyPattern(rf"[\s\S][{MARK_CLASS}\uff9e\uff9f]*")
_ATOM = LazyPattern(f"{_UNSPACED._source}[{MARK_CLASS}]*|[^{_UNSPACED._source[1:-1]}]+")


def _pieces(run: str, texts: Sequence[str]) -> bool:
    """Report whether an unspaced run splits into pieces that each occur in a text, so a dropped phrase still passes.

    @param run (str): the folded run.
    @param texts (Sequence[str]): the folded cited texts.
    @return (bool): True when pieces of two or more characters, cut only between CJK/Thai characters and never before
        a combining mark, cover the run, and each digit or Latin stretch inside a piece occurs in the same text as a
        whole word or digit group; a run of one character must occur itself.
    """
    if len(run) == 1:
        return any(run in text for text in texts)
    atoms = _ATOM.findall(run)
    size = len(atoms)
    starts = [0]
    for atom in atoms:
        starts.append(starts[-1] + len(atom))
    stops = []
    for text in texts:
        stop = [size] * (size + 1)
        for j in range(size - 1, -1, -1):
            held = _UNSPACED.match(atoms[j]) or _whole(atoms[j]).search(text)
            stop[j] = stop[j + 1] if held else j
        stops.append(stop)
    cover = [0] * (size + 2)
    last = [-1] * len(texts)
    depth = 0
    for i in range(size):
        depth += cover[i]
        if i and not depth:
            continue
        lo = i if len(atoms[i]) >= 2 else i + 1
        for t, (text, stop) in enumerate(zip(texts, stops, strict=True)):
            low, high = max(i - 1, last[t]), stop[i] - 1
            while low < high:
                mid = (low + high + 1) // 2
                if run[starts[i] : starts[mid + 1]] in text:
                    low = mid
                else:
                    high = mid - 1
            last[t] = low
            if low >= lo:
                cover[lo + 1] += 1
                cover[low + 2] -= 1
    return depth + cover[size] > 0


def _missing(
    terms: Sequence[tuple[str, str | tuple[str, str, str, bool]]],
    pool: Sequence[tuple[bool, set[str], str, list]],
) -> list[tuple[str, str | tuple[str, str, str, bool]]]:
    """List the terms that cited records do not hold: a digit group or a number with a superscript, subscript, or
    fraction, a word stem, an unspaced run's pieces, or a number.

    @param terms (Sequence[tuple[str, str | tuple[str, str, str, bool]]]): each term as written, and its folded stem,
        its folded digit group, or its number with sign and marks.
    @param pool (Sequence[tuple[bool, set[str], str, list]]): each record's entity flag, stems, folded text and numbers.
    @return (list[tuple[str, str | tuple[str, str, str, bool]]]): the terms not held with their keys, in order.
    """
    words = set().union(*(record[1] for record in pool))
    texts = [record[2] for record in pool]
    return [
        (term, key)
        for term, key in terms
        if not (
            any(_holds_numbers(record[3], [key]) for record in pool)
            if isinstance(key, tuple)
            else any(_on_boundary(text, key, figures=False) for text in texts)
            if _JOINT.search(key) or _digit_groups(key) == [key]
            else key in words or (_UNSPACED.search(key) and _pieces(key, texts))
        )
    ]


def _cited(sentence: str, texts: Mapping[int, object]) -> list[int]:
    """Read the numbers a sentence cites, from each [n], [^n], or 【n】, and from a range [n-m] its ends and the numbers
    between them that the evidence holds.

    @param sentence (str): the sentence.
    @param texts (Mapping[int, object]): the evidence records by number.
    @return (list[int]): the cited numbers, in order.
    """
    cited: set[int] = set()
    for marker in _MARKERS.findall(sentence):
        for low, high in _RANGE.findall(marker):
            ends = {int(low), int(high or low)}
            cited |= ends | {n for n in range(min(ends), max(ends) + 1) if n in texts}
    return sorted(cited)


def check_citations(answer: str, evidence: CitationEvidence) -> CitationReport:
    """Check an answer's [n] citations against numbered retrieve evidence, without an LLM.

    Args:
        answer: the answer, citing context records as [n], [n, m], [n-m], [^n], or 【n】.
        evidence: the numbered RetrievalResult, its JSON, or its evidence list.

    Returns:
        ok (False for an answer with no words), the cited numbers not in the evidence, the sentences with no
        citation, and the sentences citing a known record with words that none of their cited records hold, with
        the cited record holding the most of its words (the first on a tie), or None when none holds any. When
        every cited record is an entity record, only that one supports it. An uncited sentence with a negation and
        no word beyond common words and words such as graph, context, and say, as in "I don't know.", is a refusal
        and passes.
    """
    if not isinstance(answer, str):
        raise ValidationError(f"answer must be a string, got {type_name(answer)}", field="answer")
    texts = _evidence_texts(evidence)
    unknown: set[int] = set()
    uncited: list[str] = []
    unsupported: list[UnsupportedSentence] = []
    answered = False
    for sentence in _sentences(answer):
        cited = _cited(sentence, texts)
        unknown.update(n for n in cited if n not in texts)
        if not _word_runs(_MARKERS.sub(" ", sentence)):
            continue
        answered = True
        if not cited and _NEGATION.search(sentence) and all(key in _REFUSAL for _, key in _terms(sentence)):
            continue
        if not cited:
            uncited.append(sentence)
            continue
        if all(n not in texts for n in cited):
            continue
        records = [
            (
                texts[n][0],
                {stem(word) for word in _figure_runs(_CLITIC.sub("", _ELISION.sub("", _fold_evidence(texts[n][1]))))},
                _fold_evidence(texts[n][1]).translate(_PLAIN),
                _numbers(_fold_evidence(texts[n][1])),
            )
            for n in cited
            if n in texts
        ]
        terms = _terms(sentence)
        held = [len(terms) - len(_missing(terms, [record])) for record in records]
        best = held.index(max(held))
        pool = [records[best]] if all(record[0] for record in records) else records
        lacking = _missing(terms, pool)
        words_missing = [key for _, key in lacking if isinstance(key, str)]
        missing = list(
            dict.fromkeys(term for term, key in lacking if isinstance(key, str) or key[2] not in words_missing)
        )
        if missing:
            closest = [n for n in cited if n in texts][best] if held[best] else None
            unsupported.append(UnsupportedSentence(sentence=sentence, cited=cited, missing=missing, closest=closest))
    return CitationReport(
        ok=answered and not (unknown or uncited or unsupported),
        unknown=sorted(unknown),
        uncited=uncited,
        unsupported=unsupported,
    )
