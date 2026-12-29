from __future__ import annotations

import asyncio
import logging
import os
import re
import sys
import threading
from contextlib import suppress
from dataclasses import dataclass, field

from .._marks import MARK_CLASS, UPPERCASE_CLASS
from .._tracing import span
from .._unicode import CASELESS_LETTER, DECIMAL_CLASS, LETTER_CLASS, WORD_CLASS, LazyPattern, lower, upper
from ..errors import LLM_HINT, install_command, shell_command
from ..models import EntityInput, Extraction, InsertWarning, ParsedDocument
from .extractor import _FALLBACK_TYPE, LLMExtractor, _RelOut, _WarningSink, log_partial_failures

_log = logging.getLogger(__name__)

__all__ = ["NERExtractor", "NoExtractor"]


@dataclass
class _SpacyCache:
    models: dict[str, object | None] = field(default_factory=dict)
    has_lib: bool = False


_SPACY = _SpacyCache()
_SPACY_LOCK = threading.Lock()
_DEFAULT_SPACY_MODEL = "en_core_web_sm"
_TYPE_MAP = {
    "PERSON": "Person",
    "PER": "Person",
    "ORG": "Organization",
    "GPE": "Place",
    "LOC": "Place",
    "PRODUCT": "Product",
    "EVENT": "Event",
    "WORK_OF_ART": "Work",
    "FAC": "Facility",
    "NORP": "Group",
    "LAW": "Law",
    "LANGUAGE": "Language",
}
_WORD = rf"[{WORD_CLASS}&.'\-{MARK_CLASS}]"
_DOT = ".\u2024\ufe52\uff0e"
_ENDS_IN_DOT = _DOT + "\u2025\u2026\u33c2\u33c7\u33d8\ufe19\ufe30"
_DOT_START = rf"(?<![{WORD_CLASS}{MARK_CLASS}{_ENDS_IN_DOT}])[{_DOT}]"
_NAME = rf"(?:{_DOT_START})?[{UPPERCASE_CLASS}]{_WORD}*(?:[+#]+(?![{LETTER_CLASS}+#]){_WORD}*)?"
_NUMBER = rf"[{DECIMAL_CLASS}]{_WORD}*"
_CAP = LazyPattern(rf"({_NAME}(?:\s+(?:of\s+)?{_NAME})*)(?:\s+{_NUMBER})*")
_ITEM = LazyPattern(r"\s*(?:[-*+\u2022]\s|[0-9]+[.)]\s|[^\s:]+:(?:\s|$))")
_ROW = LazyPattern(rf"\||\S\t+\S|[,;][\"']?[{LETTER_CLASS}]")
_HAS_WORD = LazyPattern(rf"[{WORD_CLASS}]")
_LOWER_START = LazyPattern(rf"\s*(?![{UPPERCASE_CLASS}])[{LETTER_CLASS}]")
_LOWER_END = LazyPattern(rf"(?:^|\s)(?![{UPPERCASE_CLASS}])[{LETTER_CLASS}]\S*\s*$")
_ARTICLES = frozenset({"the", "la", "le", "les", "el", "los", "las", "die", "der", "das"})
_BEFORE_OF = frozenset(
    {
        "all",
        "any",
        "both",
        "either",
        "few",
        "half",
        "many",
        "more",
        "most",
        "much",
        "neither",
        "none",
        "one",
        "part",
        "several",
        "some",
        "that",
        "these",
        "this",
        "those",
        "three",
        "two",
    }
)
_CASELESS = LazyPattern(CASELESS_LETTER)
_SENT = re.compile(r"(?<=[.!?])\s+")
_OPENERS = frozenset(
    {
        "about",
        "across",
        "action",
        "actions",
        "after",
        "afterwards",
        "again",
        "agenda",
        "agreed",
        "already",
        "also",
        "although",
        "always",
        "and",
        "anyway",
        "apparently",
        "as",
        "asked",
        "at",
        "attendees",
        "basically",
        "because",
        "before",
        "besides",
        "but",
        "by",
        "called",
        "consequently",
        "currently",
        "decided",
        "despite",
        "discussed",
        "during",
        "each",
        "earlier",
        "emailed",
        "eventually",
        "every",
        "finally",
        "for",
        "fortunately",
        "from",
        "furthermore",
        "hello",
        "hence",
        "hi",
        "honestly",
        "how",
        "however",
        "if",
        "in",
        "initially",
        "instead",
        "into",
        "joined",
        "later",
        "luckily",
        "maybe",
        "meanwhile",
        "met",
        "moreover",
        "never",
        "nevertheless",
        "next",
        "nonetheless",
        "note",
        "notes",
        "now",
        "often",
        "on",
        "once",
        "or",
        "otherwise",
        "overall",
        "participants",
        "perhaps",
        "please",
        "previously",
        "recently",
        "reviewed",
        "sent",
        "since",
        "so",
        "sometimes",
        "soon",
        "spoke",
        "still",
        "subject",
        "summary",
        "talked",
        "then",
        "therefore",
        "though",
        "through",
        "throughout",
        "thus",
        "today",
        "todo",
        "told",
        "tomorrow",
        "tonight",
        "unfortunately",
        "unless",
        "until",
        "upon",
        "usually",
        "via",
        "what",
        "when",
        "whenever",
        "where",
        "whereas",
        "which",
        "while",
        "why",
        "with",
        "within",
        "without",
        "yes",
        "yesterday",
        "yet",
    }
)
_ALONE = frozenset(
    {
        "the",
        "a",
        "an",
        "he",
        "she",
        "it",
        "they",
        "we",
        "you",
        "i",
        "this",
        "that",
        "these",
        "those",
        "there",
        "here",
        "his",
        "her",
        "their",
        "our",
        "your",
        "its",
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
        "sunday",
        "january",
        "february",
        "march",
        "april",
        "may",
        "june",
        "july",
        "august",
        "september",
        "october",
        "november",
        "december",
    }
)


def _spacy_model() -> str:
    """Name the spaCy model to load: SELFGRAPH_SPACY_MODEL, else the small English one.

    @return (str): the model name.
    """
    return os.environ.get("SELFGRAPH_SPACY_MODEL") or _DEFAULT_SPACY_MODEL


def _nlp() -> object | None:
    """Load the spaCy model SELFGRAPH_SPACY_MODEL names once.

    @return (object | None): the model, or None when spaCy or the model is not installed.
    """
    name = _spacy_model()
    with _SPACY_LOCK:
        if name not in _SPACY.models:
            model = None
            try:
                import spacy
            except ImportError:  # pragma: no cover
                _SPACY.has_lib = False
            else:
                _SPACY.has_lib = True
                with suppress(OSError), span("selfgraph.spacy.load"):
                    model = spacy.load(name)
            _SPACY.models[name] = model
        return _SPACY.models[name]


async def load_spacy() -> None:
    """Load the spaCy model in a thread the first time, so the event loop keeps running meanwhile."""
    if _spacy_model() not in _SPACY.models:
        await asyncio.to_thread(_nlp)


def _spacy_extract(nlp, text: str):
    doc = nlp(text)
    entities = [EntityInput(type=_TYPE_MAP.get(e.label_, _FALLBACK_TYPE), name=e.text) for e in doc.ents]
    tok_ent = {i: e for e in doc.ents for i in range(e.start, e.end)}

    def ent_for(token):
        for node in token.subtree:
            if node.i in tok_ent:
                return tok_ent[node.i]
        return None

    relations = []
    for tok in doc:
        if tok.pos_ != "VERB":
            continue
        subjects = [c for c in tok.children if c.dep_ in ("nsubj", "nsubjpass")]
        objects = [c for c in tok.children if c.dep_ in ("dobj", "attr", "dative", "oprd")]
        for prep in (c for c in tok.children if c.dep_ == "prep"):
            objects += [c for c in prep.children if c.dep_ == "pobj"]
        for subj in subjects:
            se = ent_for(subj)
            if se is None:
                continue
            for obj in objects:
                oe = ent_for(obj)
                if oe is not None and oe.text != se.text:
                    relations.append(_RelOut(from_name=se.text, type=upper(tok.lemma_ or tok.text), to_name=oe.text))
    return entities, relations


def _clean(name: str) -> str:
    """Collapse the whitespace in a matched name and strip the sentence punctuation after it, keeping a leading dot.

    @param name (str): the matched text.
    @return (str): the cleaned name.
    """
    return " ".join(name.split()).rstrip(".,;:!?")


def _skipped(word: str, before_of: bool) -> bool:
    """Tell whether a word at the start of a capitalised run is dropped: an opener, or the "of" one leaves behind.

    @param word (str): the cleaned word.
    @param before_of (bool): "of" follows, so a word such as one, most, or those is dropped too.
    @return (bool): True when the name starts after the word.
    """
    if word == "of" or (before_of and lower(word) in _BEFORE_OF):
        return True
    return lower(word) in _OPENERS and word[1:] == lower(word[1:])


def _name(match: re.Match[str]) -> str:
    """Return the cleaned name in a capitalised run without leading sentence openers or a possessive 's that ends it.

    @param match (re.Match[str]): a match of the capitalised-run pattern.
    @return (str): the name, or "" when the run is only openers, a pronoun, a weekday, or a month.
    """
    lead = [_clean(word) for word in match.group(1).split()]
    words = match.group(0).split()
    if lead[-1].endswith("'s"):
        lead[-1] = words[len(lead) - 1] = lead[-1][:-2]
    skip = 0
    while skip < len(lead) and _skipped(lead[skip], lead[skip + 1 : skip + 2] == ["of"]):
        skip += 1
    rest = lead[skip:]
    if not rest or (len(rest) == 1 and lower(rest[0]) in _ALONE):
        return ""
    return _clean(" ".join(words[skip:]))


def _goes_on(prev: str, line: str) -> bool:
    """Tell whether a line goes on with the sentence of the line before it, as wrapped prose does.

    @param prev (str): the line before.
    @param line (str): the line.
    @return (bool): True when both hold a word, the line is no list item or key: value field, neither is a table row,
        and one of them ends or starts with a lowercase word.
    """
    if any(not _HAS_WORD.search(one) or _ROW.search(one) for one in (prev, line)) or _ITEM.match(line):
        return False
    return _LOWER_END.search(prev) is not None or _LOWER_START.match(line) is not None


def _units(text: str) -> list[list[str]]:
    """Split text into sentences, ending one also at a line break that wrapped prose would not have.

    @param text (str): the text.
    @return (list[list[str]]): the lines of each sentence.
    """
    units: list[list[str]] = []
    for sentence in _SENT.split(text):
        prev = ""
        for line in sentence.splitlines():
            if not units or not _goes_on(prev, line):
                units.append([])
            units[-1].append(line)
            prev = line
    return units


def _bare(name: str, names: set[str]) -> str:
    """Drop a leading article from a name when the text also has the name without it.

    @param name (str): the name.
    @param names (set[str]): every name in the text.
    @return (str): the name without the article, or the name as it is.
    """
    article, _, rest = name.partition(" ")
    return rest if lower(article) in _ARTICLES and rest in names else name


def capitalized_names(text: str) -> list[str]:
    """List the distinct names in a text that capital letters mark, in text order; none runs over a sentence end.

    A name such as University of Oxford is listed as its parts, so another text that says only Oxford shares one.

    @param text (str): the text.
    @return (list[str]): the names.
    """
    found = (m for part in _SENT.split(text) for line in part.splitlines() for m in _CAP.finditer(line))
    return list(dict.fromkeys(n for name in map(_name, found) for n in name.split(" of ") if n))


def _regex_extract(text: str):
    entities, relations = [], []
    units = [[n for n in (_name(m) for line in unit for m in _CAP.finditer(line)) if n] for unit in _units(text)]
    every = {n for unit in units for n in unit}
    for unit in units:
        names = list(dict.fromkeys(_bare(n, every) for n in unit))
        entities.extend(EntityInput(type=_FALLBACK_TYPE, name=name) for name in names)
        relations.extend(
            _RelOut(from_name=a, type="RELATED_TO", to_name=b) for a, b in zip(names, names[1:], strict=False)
        )
    return entities, relations


def _caseless_warning() -> InsertWarning:
    """Build the warning that the regex pass skipped text in a script without capital letters.

    @return (InsertWarning): the caseless_script warning.
    """
    message = (
        "the heuristic regex finds names by their capital letters, so it skipped text in a script without them, "
        f"such as Chinese, Japanese, Arabic, or Hindi; for model-based extraction, {LLM_HINT}"
    )
    return InsertWarning(code="caseless_script", message=message)


class NoExtractor:
    tier = "off"

    async def extract(self, document: ParsedDocument) -> Extraction:
        """Extract nothing, so a text is stored with its source and passages only.

        @param document (ParsedDocument): the document, left unread.
        @return (Extraction): no facts.
        """
        return Extraction()


def _spacy_hint(caseless: bool) -> str:
    """Say how to get spaCy NER running, without suggesting the English model for text in a script it cannot read.

    @param caseless (bool): the text has letters of a script without capital letters.
    @return (str): the hint.
    """
    model = _spacy_model()
    if not _SPACY.has_lib:
        return f"run {install_command('ner')} for spaCy NER"
    if caseless and model == _DEFAULT_SPACY_MODEL:
        return "set SELFGRAPH_SPACY_MODEL to a spaCy model for the text's language for spaCy NER"
    download = [sys.executable or "python", "-m", "spacy", "download", model]
    command = shell_command(download, quote="'")
    return f"run {command} for spaCy NER"


class NERExtractor(_WarningSink):
    def __init__(self, engine: str = "spacy", logged: set[str] | None = None) -> None:
        """An LLM-free extractor: spaCy NER when asked for and installed, else a regex pass.

        @param engine (str): "spacy" to use spaCy when it and a model are installed, or "regex" to never load it.
        @param logged (set[str] | None): codes already logged, shared by a graph's inserts so each logs once.
        """
        self._warnings: list[InsertWarning] = []
        self._logged = set() if logged is None else logged
        self._engine = engine
        self.tier = "spacy" if engine == "spacy" and _nlp() is not None else "regex"
        named = _spacy_model() if self.tier == "spacy" else _DEFAULT_SPACY_MODEL
        self.model = None if named == _DEFAULT_SPACY_MODEL else named

    async def extract(self, document: ParsedDocument) -> Extraction:
        nlp = _nlp() if self._engine == "spacy" else None
        code = "basic_extraction"
        self.tier = "regex" if nlp is None else "spacy"
        caseless = nlp is None and not document.text.isascii() and _CASELESS.search(document.text) is not None
        if nlp is not None:
            entities, relations = _spacy_extract(nlp, document.text)
            code, engine = "ner_extraction", "spaCy NER"
        else:
            entities, relations = _regex_extract(document.text)
            engine = "heuristic regex" if self._engine != "spacy" else f"heuristic regex; {_spacy_hint(caseless)}"
        message = f"extracted without an LLM using {engine}; for model-based extraction, {LLM_HINT}"
        self._warnings = [InsertWarning(code=code, message=message)]
        if caseless:
            self._warnings.append(_caseless_warning())
        for warning in self._warnings:
            if warning.code not in self._logged:
                self._logged.add(warning.code)
                _log.warning("%s: %s", warning.code, warning.message, extra={"code": warning.code})
        facts = LLMExtractor._assemble(entities, relations, [], [], self._warnings)
        log_partial_failures(self._warnings)
        return facts
