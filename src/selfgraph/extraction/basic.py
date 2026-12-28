from __future__ import annotations

import logging
import re
import sys
from dataclasses import dataclass

from .._marks import MARK_CLASS, UPPERCASE_CLASS
from .._unicode import CASELESS_LETTER, DECIMAL_CLASS, LETTER_CLASS, WORD_CLASS, LazyPattern, lower, upper
from ..errors import LLM_HINT, shell_command
from ..models import EntityInput, Extraction, InsertWarning, ParsedDocument
from .extractor import _FALLBACK_TYPE, LLMExtractor, _RelOut, _WarningSink, log_partial_failures

_log = logging.getLogger("selfgraph")

__all__ = ["NERExtractor", "NoExtractor"]


@dataclass
class _SpacyCache:
    nlp: object | None = None
    ready: bool = False
    has_lib: bool = False


_SPACY = _SpacyCache()
_TYPE_MAP = {
    "PERSON": "Person",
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
_CAP = LazyPattern(rf"({_NAME}(?:\s+{_NAME})*)(?:\s+{_NUMBER})*")
_CASELESS = LazyPattern(CASELESS_LETTER)
_SENT = re.compile(r"(?<=[.!?])\s+")
_OPENERS = frozenset(
    {
        "about",
        "across",
        "after",
        "afterwards",
        "again",
        "already",
        "also",
        "although",
        "always",
        "and",
        "anyway",
        "apparently",
        "as",
        "at",
        "basically",
        "because",
        "before",
        "besides",
        "but",
        "by",
        "consequently",
        "currently",
        "despite",
        "during",
        "each",
        "earlier",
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
        "later",
        "luckily",
        "maybe",
        "meanwhile",
        "moreover",
        "never",
        "nevertheless",
        "next",
        "nonetheless",
        "now",
        "often",
        "on",
        "once",
        "or",
        "otherwise",
        "overall",
        "perhaps",
        "please",
        "previously",
        "recently",
        "since",
        "so",
        "sometimes",
        "soon",
        "still",
        "then",
        "therefore",
        "though",
        "through",
        "throughout",
        "thus",
        "today",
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


def _nlp() -> object | None:
    """Load the spaCy English model once.

    @return (object | None): the model, or None when spaCy or its model is not installed.
    """
    if not _SPACY.ready:
        _SPACY.ready = True
        try:
            import spacy
        except ImportError:  # pragma: no cover
            return None
        _SPACY.has_lib = True
        try:
            _SPACY.nlp = spacy.load("en_core_web_sm")
        except OSError:  # pragma: no cover
            _SPACY.nlp = None
    return _SPACY.nlp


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
                    relations.append(_RelOut(from_name=se.text, type=upper(tok.lemma_), to_name=oe.text))
    return entities, relations


def _clean(name: str) -> str:
    """Collapse the whitespace in a matched name and strip the sentence punctuation after it, keeping a leading dot.

    @param name (str): the matched text.
    @return (str): the cleaned name.
    """
    return " ".join(name.split()).rstrip(".,;:!?")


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
    while skip < len(lead) and lower(lead[skip]) in _OPENERS and lead[skip][1:] == lower(lead[skip][1:]):
        skip += 1
    rest = lead[skip:]
    if not rest or (len(rest) == 1 and lower(rest[0]) in _ALONE):
        return ""
    return _clean(" ".join(words[skip:]))


def _regex_extract(text: str):
    entities, relations = [], []
    for sentence in _SENT.split(text):
        found = [m for line in sentence.splitlines() for m in _CAP.finditer(line)]
        names = list(dict.fromkeys(n for n in map(_name, found) if n))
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

    async def extract(self, document: ParsedDocument) -> Extraction:
        nlp = _nlp() if self._engine == "spacy" else None
        code = "basic_extraction"
        self.tier = "regex" if nlp is None else "spacy"
        if nlp is not None:
            entities, relations = _spacy_extract(nlp, document.text)
            code, engine = "ner_extraction", "spaCy NER"
        elif self._engine != "spacy":
            entities, relations = _regex_extract(document.text)
            engine = "heuristic regex"
        else:
            entities, relations = _regex_extract(document.text)
            if _SPACY.has_lib:
                download = [sys.executable or "python", "-m", "spacy", "download", "en_core_web_sm"]
                command = shell_command(download, quote="'")
                engine = f"heuristic regex; run {command} for spaCy NER"
            else:
                engine = "heuristic regex; install the 'ner' extra for spaCy NER"
        message = f"extracted without an LLM using {engine}; for model-based extraction, {LLM_HINT}"
        self._warnings = [InsertWarning(code=code, message=message)]
        if nlp is None and not document.text.isascii() and _CASELESS.search(document.text):
            self._warnings.append(_caseless_warning())
        for warning in self._warnings:
            if warning.code not in self._logged:
                self._logged.add(warning.code)
                _log.warning("%s: %s", warning.code, warning.message)
        facts = LLMExtractor._assemble(entities, relations, [], [], self._warnings)
        log_partial_failures(self._warnings)
        return facts
