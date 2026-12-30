from __future__ import annotations

import re
from collections import deque
from collections.abc import Iterator, Sequence
from itertools import groupby, zip_longest
from typing import TypeVar

from .errors import ErrorCode, ValidationError
from .ids import type_name
from .models import Evidence, EvidenceInput, Extraction, InsertWarning

__all__ = ["PATTERNS", "Redact", "Redactor", "redacted_warning", "redactor"]

Redact = bool | Sequence[str]
_Quoted = TypeVar("_Quoted", Evidence, EvidenceInput)

_NAME = r"""\b[A-Za-z0-9_.-]{0,40}(?:key|secret|token|password|passwd|pwd)(?![A-Za-z0-9_.-])["']?[ \t]*"""
_QUOTED = r'"[^"\r\n]+"|' + r"'[^'\r\n]+'"
_VALUE = r"""[^ \t\r\n"'`,;&()]"""
PATTERNS: tuple[tuple[str, str, str], ...] = (
    ("", r"<private>[\s\S]*?(?:</private>|(?![\s\S]))", "[private]"),
    (
        "",
        r"-----BEGIN[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?"
        r"(?:-----END[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|(?![\s\S]))",
        "[redacted]",
    ),
    (r"\b[a-z][a-z0-9+.-]{0,30}://[^ \t\r\n:/?#@]{0,128}:", r"[^ \t\r\n/?#\[\]]+(?=@)", "[redacted]"),
    (r"\bBearer[ \t]+", r"(?=[A-Za-z._~+/=-]*[0-9])[A-Za-z0-9._~+/=-]{16,}", "[redacted]"),
    (r"\bAuthorization:[ \t]*Basic[ \t]+", r"[A-Za-z0-9+/]{8,}={0,2}", "[redacted]"),
    ("", r"\bsk-[A-Za-z0-9_-]{20,}", "[redacted]"),
    ("", r"\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}", "[redacted]"),
    ("", r"\bgh[oprsu]_[A-Za-z0-9]{20,}", "[redacted]"),
    ("", r"\bgithub_pat_[A-Za-z0-9_]{20,}", "[redacted]"),
    ("", r"\bgl(?:pat|rt|dt|ptt)-[A-Za-z0-9_-]{20,}", "[redacted]"),
    ("", r"\bxox[abepr]-[A-Za-z0-9-]{10,}", "[redacted]"),
    ("", r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b", "[redacted]"),
    ("", r"\bAIza[A-Za-z0-9_-]{35}", "[redacted]"),
    ("", r"\bwhsec_[A-Za-z0-9]{24,}", "[redacted]"),
    ("", r"(?<![0-9])[0-9]{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])", "[redacted]"),
    ("", r"\bxapp-[A-Za-z0-9-]{10,}", "[redacted]"),
    ("", r"\bhf_[A-Za-z0-9]{30,}", "[redacted]"),
    ("", r"\bnpm_[A-Za-z0-9]{36,}", "[redacted]"),
    ("", r"\bpypi-[A-Za-z0-9_-]{50,}", "[redacted]"),
    ("", r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}", "[redacted]"),
    ("", r"\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}", "[redacted]"),
    ("", r"\bya29\.[A-Za-z0-9_-]{20,}", "[redacted]"),
    ("", r"\bdo[opr]_v1_[a-f0-9]{64}", "[redacted]"),
    ("", r"\bshp(?:at|ca|pa|ss)_[a-f0-9]{32}", "[redacted]"),
    ("", r"\bdapi[a-f0-9]{32}", "[redacted]"),
    ("", r"\bgsk_[A-Za-z0-9]{40,}", "[redacted]"),
    ("", r"\blin_(?:api|oauth)_[A-Za-z0-9]{32,}", "[redacted]"),
    ("", r"\bGOCSPX-[A-Za-z0-9_-]{20,}", "[redacted]"),
    ("", r"\bhv[brs]\.[A-Za-z0-9_-]{24,}", "[redacted]"),
    ("", r"\bATATT3[A-Za-z0-9_=-]{20,}", "[redacted]"),
    ("", r"\bntn_[A-Za-z0-9]{40,}", "[redacted]"),
    ("", r"\bsecret_[A-Za-z0-9]{43}\b", "[redacted]"),
    ("", r"\bsbp_[a-f0-9]{40}", "[redacted]"),
    ("", r"\bPMAK-[a-f0-9]{24}-[a-f0-9]{34}", "[redacted]"),
    ("", r"\br8_[A-Za-z0-9]{30,}", "[redacted]"),
    ("", r"\bSK[a-f0-9]{32}\b", "[redacted]"),
    ("", r"\bsk\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}", "[redacted]"),
    ("", r"\b[MNO][DTJZ][A-Z][W-Z0-5][A-Za-z0-9_-]{19,24}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}", "[redacted]"),
    ("", r"\bAGE-SECRET-KEY-1[A-Z0-9]{50,}", "[redacted]"),
    ("", r"\bdp\.(?:st|pt|ct|sa|scim|audit)\.(?:[a-z0-9_-]{2,35}\.)?[A-Za-z0-9]{40,}", "[redacted]"),
    ("", r"(?<![A-Za-z0-9_-])key-(?=[A-Za-z]*[0-9])[A-Za-z0-9]{32}(?![A-Za-z0-9_-])", "[redacted]"),
    (r"\bhttps?://hooks\.slack\.com/services/", r"[A-Za-z0-9_/-]{20,}", "[redacted]"),
    (r"\bhttps?://(?:[a-z]+\.)?discord(?:app)?\.com/api/webhooks/", r"[0-9]+/[A-Za-z0-9_-]{20,}", "[redacted]"),
    (
        r"""\bAuthorization["']?:[ \t]*["']?Token[ \t]+""",
        r"(?=[A-Za-z._~+/=-]*[0-9])[A-Za-z0-9._~+/=-]{16,}",
        "[redacted]",
    ),
    (
        r"""["']auth["'][ \t\r\n]*:[ \t\r\n]*["']""",
        r"""(?=[A-Za-z]*[0-9+/=]|[A-Za-z]{24})"""
        r"""(?=(?:[A-Za-z0-9+/]{4})*?(?:O[g-v]|[A-Za-z0-9+/][DTjz][o-r]|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]6))"""
        r"""(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)(?=["'])""",
        "[redacted]",
    ),
    (r"[?&;]sig=", r"(?=[A-Za-z%+/_-]*[0-9])[A-Za-z0-9%+/_-]{20,}={0,2}|[A-Za-z0-9+/]{43}=", "[redacted]"),
    (
        _NAME + r"=[ \t]*",
        _QUOTED + rf"""|(?![=>\[])(?={_VALUE}*[0-9])(?={_VALUE}*[A-Za-z]){_VALUE}{{6,}}(?![^ \t\r\n"'`,;&)])""",
        "[redacted]",
    ),
    (_NAME + r":[ \t]*", _QUOTED + rf"|(?={_VALUE}*[0-9]){_VALUE}{{8,}}", "[redacted]"),
)
_FLAGS = re.ASCII | re.IGNORECASE
_TAG = re.compile("</?private>", _FLAGS)
_TICKS = re.compile(r"(?<!\\)(?:\\\\)*(\\?)(`+)|(?:\r\n|\n|\r)(?=([ \t]*[\r\n])?)")
_FENCE = re.compile(r"[ \t>]*(?:(?:[-*+]|[0-9]+[.)])[ \t]+)*(`{3,}|~{3,})([^\r\n]*)")


def _branches() -> list[tuple[str, str, str]]:
    """Join each run of prefix patterns under one word boundary, so a scan tests the boundary once per position.

    @return (list[tuple[str, str, str]]): the shared patterns to compile, in the same order of preference.
    """
    out: list[tuple[str, str, str]] = []
    for prefixed, rows in groupby(PATTERNS, lambda row: not row[0] and row[1].startswith(r"\b")):
        if prefixed:
            out.append(("", r"\b(?:" + "|".join(secret[2:] for _, secret, _ in rows) + ")", "[redacted]"))
        else:
            out.extend(rows)
    return out


_BRANCHES = _branches()


def _next(pattern: re.Pattern[str], text: str, pos: int) -> re.Match[str] | None:
    """Find the first non-empty match of a pattern at or after a position.

    @param pattern (re.Pattern[str]): the compiled pattern.
    @param text (str): the text.
    @param pos (int): the position to search from.
    @return (re.Match[str] | None): the match, or None when there is none.
    """
    while pos <= len(text):
        match = pattern.search(text, pos)
        if match is None or match.group(0):
            return match
        pos = match.start() + 1
    return None


def _in_fence(text: str, places: list[int]) -> set[int]:
    """Find the places that stand in fenced code, where backticks make no inline code span.

    @param text (str): the text.
    @param places (list[int]): positions in it, in ascending order.
    @return (set[int]): those on a line of a fenced block, one that is never closed included.
    """
    found, fence, start, left = set(), "", 0, deque(places)
    while left:
        stop = text.find("\n", start) + 1 or len(text) + 1
        match = _FENCE.match(text, start, stop)
        mark, rest = (match[1], match[2]) if match else ("", "")
        opens = not fence and bool(mark) and not (mark[0] == "`" and "`" in rest)
        while left and left[0] < stop:
            place = left.popleft()
            if fence or opens:
                found.add(place)
        if opens:
            fence = mark
        elif fence and mark.startswith(fence) and not rest.strip():
            fence = ""
        start = stop
    return found


def _alone_in_span(text: str) -> set[int]:
    """Find the places where an inline code span starts that no earlier span can overlap.

    Backticks pair from the start of a Markdown block. A block starts after a blank line or, as a list item or a quote
    does, on any line. A place counts only when its span is the same from every line of the paragraph before it.

    @param text (str): the text.
    @return (set[int]): the place after the opening backticks of each such span with nothing but one run after it.
    """
    found: set[int] = set()
    runs: list[tuple[int, int, int]] = []
    reached = {0}

    def pair() -> None:
        closers: list[int | None] = []
        after: dict[int, int] = {}
        for index in range(len(runs) - 1, -1, -1):
            start, end, opens = runs[index]
            closers.append(after.get(opens))
            after[end - start] = index
        far = -1
        for index, closer in enumerate(reversed(closers)):
            if index not in reached:
                continue
            if closer == index + 1 and far < index:
                found.add(runs[index][1])
            reached.add(index + 1 if closer is None else closer + 1)
            far = max(far, -1 if closer is None else closer)
        runs.clear()
        reached.clear()

    for match in _TICKS.finditer(text):
        if match[2]:
            runs.append((match.start(2), match.end(2), len(match[2]) - len(match[1])))
            continue
        if match[3] is not None:
            pair()
        reached.add(len(runs))
    pair()
    return found


def _without_mentions(text: str) -> str:
    """Blank the private tags that a text only names, so that no block starts there.

    An opening tag is a mention when it is all there is in an inline code span and no closing tag follows it before the
    next opening one.

    @param text (str): the text.
    @return (str): the text at the same length, with the first character of each such tag replaced.
    """
    tags = list(_TAG.finditer(text))
    named = [
        tag.start()
        for tag, after in zip_longest(tags, tags[1:])
        if tag[0][1] != "/"
        and (after is None or after[0][1] != "/")
        and text[max(tag.start() - 1, 0)] == text[tag.end() : tag.end() + 1] == "`"
    ]
    if named:
        spans, fenced = _alone_in_span(text), _in_fence(text, named)
        named = [place for place in named if place in spans and place not in fenced]
    out, pos = [], 0
    for place in named:
        out += [text[pos:place], "\0"]
        pos = place + 1
    return "".join([*out, text[pos:]])


class Redactor:
    def __init__(self, extra: Sequence[str] = ()) -> None:
        """Compile the shared patterns into one scan and each extra pattern on its own, so its groups stay local.

        @param extra (Sequence[str]): extra regular expressions whose matches are masked as secrets.
        """
        shared = re.compile("|".join(f"({before})({secret})" for before, secret, _ in _BRANCHES), _FLAGS)
        self._patterns = [shared, *(re.compile(f"(?:{p})", _FLAGS) for p in extra)]

    def _matches(self, text: str) -> Iterator[tuple[int, re.Match[str]]]:
        """Find every private block and secret in a text, taking the leftmost match and the earliest pattern on a tie.

        @param text (str): the text.
        @return (Iterator[tuple[int, re.Match[str]]]): the place of the pattern and the match, in text order.
        """
        texts = [_without_mentions(text), *([text] * (len(self._patterns) - 1))]
        found = [_next(pattern, given, 0) for pattern, given in zip(self._patterns, texts, strict=True)]
        pos = 0
        while True:
            for index, match in enumerate(found):
                if match is not None and match.start() < pos:
                    found[index] = _next(self._patterns[index], texts[index], pos)
            live = [(match.start(), index, match) for index, match in enumerate(found) if match is not None]
            if not live:
                return
            _, index, match = min(live, key=lambda item: item[:2])
            yield index, match
            pos = match.end()

    def mask(self, text: str) -> tuple[str, int, int]:
        """Mask every private block and secret in a text.

        @param text (str): the text.
        @return (tuple[str, int, int]): the masked text, the secrets masked, and the private blocks masked.
        """
        counts = [0, 0]
        out: list[str] = []
        pos = 0
        for index, match in self._matches(text):
            out.append(text[pos : match.start()] + _replace(text, match, index, counts))
            pos = match.end()
        out.append(text[pos:])
        return "".join(out), counts[0], counts[1]

    def private_percent(self, text: str) -> int:
        """Measure how much of a text its private blocks hide.

        @param text (str): the text before it was masked.
        @return (int): the whole percent of its characters inside private blocks, rounded down.
        """
        hidden = sum(len(match[0]) for index, match in self._matches(text) if index == 0 and match[2] is not None)
        return hidden * 100 // max(len(text), 1)

    def mask_evidence(self, evidence: list[_Quoted]) -> tuple[list[_Quoted], int, int]:
        """Mask the quote of every evidence record.

        @param evidence (list[Evidence] | list[EvidenceInput]): the evidence.
        @return (tuple[list, int, int]): the evidence with masked quotes, the secrets masked, and the private
            blocks masked.
        """
        secrets = private = 0
        out = []
        for ev in evidence:
            if ev.quote:
                quote, found, hidden = self.mask(ev.quote)
                secrets, private = secrets + found, private + hidden
                ev = ev.model_copy(update={"quote": quote})
            out.append(ev)
        return out, secrets, private

    def mask_quotes(self, facts: Extraction) -> tuple[Extraction, int, int]:
        """Mask every relation evidence quote of a set of facts.

        @param facts (Extraction): the facts.
        @return (tuple[Extraction, int, int]): the facts with masked quotes, the secrets masked, and the private
            blocks masked.
        """
        secrets = private = 0
        relations = []
        for rel in facts.relations:
            evidence, found, hidden = self.mask_evidence(rel.evidence)
            secrets, private = secrets + found, private + hidden
            relations.append(rel.model_copy(update={"evidence": evidence}))
        return facts.model_copy(update={"relations": relations}), secrets, private


def _replace(text: str, match: re.Match[str], index: int, counts: list[int]) -> str:
    """Build the mask for one match and count it as a secret or a private block.

    @param text (str): the text the match is in.
    @param match (re.Match[str]): the match.
    @param index (int): 0 for the shared patterns, or the extra pattern's place after them.
    @param counts (list[int]): the secrets and private blocks masked so far, updated in place.
    @return (str): the text that replaces the match.
    """
    if index == 0:
        for group, (_, _, mask) in enumerate(_BRANCHES):
            if match.group(2 * group + 2) is not None:
                counts[group == 0] += 1
                return text[slice(*match.span(2 * group + 1))] + mask
    counts[0] += 1
    return "[redacted]"


_DEFAULT: list[Redactor] = []


def redactor(value: object, code: ErrorCode | None = None) -> Redactor | None:
    """Check a redact option and build its redactor: True for the shared patterns, False for none, or extra patterns.

    @param value (object): True, False, or a list of extra regular expressions masked along with the shared ones.
    @param code (ErrorCode | None): the error code for a bad value, or None for the ValidationError default.
    @return (Redactor | None): the redactor, or None when redaction is off.
    """
    if value is False:
        return None
    if value is True or (isinstance(value, list | tuple) and not value):
        if not _DEFAULT:
            _DEFAULT.append(Redactor())
        return _DEFAULT[0]
    if not isinstance(value, list | tuple) or not all(isinstance(p, str) and p for p in value):
        raise ValidationError(
            f"redact must be true, false, or a list of regular expressions, got {type_name(value)}",
            code=code,
            field="redact",
        )
    for pattern in value:
        try:
            re.compile(f"(?:{pattern})", _FLAGS)
        except re.error as exc:
            raise ValidationError(
                f"redact pattern {pattern!r} is not a valid regular expression", code=code, field="redact"
            ) from exc
    return Redactor(value)


def redacted_warning(secrets: int, private: int, percent: int | None = None) -> list[InsertWarning]:
    """Report how many secrets and private blocks an insert masked, without their values.

    @param secrets (int): the secrets masked.
    @param private (int): the private blocks masked.
    @param percent (int | None): the percent of the text the private blocks hide, or None when they are not in it.
    @return (list[InsertWarning]): the redacted warning, or nothing when nothing was masked.
    """
    if not secrets and not private:
        return []
    share = "" if percent is None else f", {percent or 'less than 1'}% of the text,"
    message = (
        f"masked {secrets} secret{'' if secrets == 1 else 's'} and {private} private "
        f"block{'' if private == 1 else 's'}{share} before the text was stored or sent to the LLM"
    )
    return [InsertWarning(code="redacted", message=message)]
