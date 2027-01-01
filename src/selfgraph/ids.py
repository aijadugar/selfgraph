from __future__ import annotations

import hashlib
import math
import re
import unicodedata
from collections.abc import Callable, Mapping
from datetime import date
from functools import lru_cache, wraps
from typing import Any, TypeVar, cast

from ._marks import FORMAT_CLASS, MARK_CLASS
from ._unicode import ALNUM_CLASS, DECIMAL_CLASS, SYMBOL_CLASS, WORD_CLASS, LazyPattern, casefold, lower, upper
from .errors import FIND_HINT, ValidationError

__all__ = [
    "slug",
    "type_name",
    "entity_id",
    "canonical_entity_id",
    "relation_id",
    "normalize_rel_type",
    "preference_id",
    "decision_id",
    "profile_id",
    "source_node_id",
    "source_version_id",
    "text_version_id",
    "chunk_id",
    "evidence_id",
    "quote_label",
    "quote_reltype",
    "require_identifier",
]

_SURROGATE = re.compile(r"[\ud800-\udfff]")
_UNSTORABLE = re.compile(r"[\x00\ud800-\udfff]")
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]")
_LINE_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]")


def _has_surrogate(text: str) -> bool:
    """Report whether text contains a lone surrogate code point, which cannot be UTF-8 encoded.

    @param text (str): the text to inspect.
    @return (bool): True when a surrogate character is present.
    """
    return _SURROGATE.search(text) is not None


def _unstorable(text: str) -> bool:
    """Report whether text holds a NUL or a lone surrogate, which some backends cannot store or encode.

    @param text (str): the text to inspect.
    @return (bool): True when a NUL or surrogate character is present.
    """
    return _UNSTORABLE.search(text) is not None


def _has_control(text: str, *, lines: bool = False) -> bool:
    """Report whether text contains a C0/C1 control character, DEL, or a lone surrogate.

    @param text (str): the text to inspect.
    @param lines (bool): allow tabs, line feeds, and carriage returns, as free text holds.
    @return (bool): True when a control or surrogate character is present.
    """
    return (_LINE_CONTROL if lines else _CONTROL).search(text) is not None


def _is_blank(value: str) -> bool:
    """Report whether text has no visible character once format characters and whitespace are removed.

    @param value (str): the text to inspect.
    @return (bool): True when nothing but whitespace remains after dropping the pinned format characters.
    """
    return not _FORMAT.sub("", value).strip()


_PROTO_KEY_ERROR = "property and external id keys cannot be '__proto__'"
_MAX_JSON_DEPTH = 64
MAX_SAFE_INTEGER = 2**53 - 1


_ATOMS = frozenset({str, int, float, bool, type(None)})


def _reject_proto_keys(value: _T) -> _T:
    """Reject __proto__ keys before property or external-id values are parsed.

    @param value (_T): the raw input, traversed through mappings and sequences.
    @return (_T): the unchanged input; raises ValidationError for a __proto__ key.
    """
    if type(value) is dict and "__proto__" not in value and all(type(item) in _ATOMS for item in value.values()):
        return value
    pending = [value]
    seen = set()
    while pending:
        item = pending.pop()
        if type(item) in _ATOMS or not isinstance(item, Mapping | list | tuple) or id(item) in seen:
            continue
        seen.add(id(item))
        if isinstance(item, Mapping):
            if "__proto__" in item:
                raise ValidationError(_PROTO_KEY_ERROR)
            pending.extend(item.values())
        else:
            pending.extend(item)
    return value


def _require_json_depth(name: str, value: object) -> None:
    """Bound the nesting of a raw JSON value without recursing, so it can run before pydantic walks the value.

    @param name (str): the field name for error messages.
    @param value (object): the raw input, traversed through mappings and sequences.
    @return (None): nothing; raises ValidationError past the depth that _require_clean_json allows.
    """
    pending = [(value, 0)]
    while pending:
        item, depth = pending.pop()
        if depth > _MAX_JSON_DEPTH:
            raise ValidationError(f"{name} is nested too deeply; keep it under {_MAX_JSON_DEPTH} levels")
        if isinstance(item, Mapping):
            pending.extend((child, depth + 1) for child in item.values())
        elif isinstance(item, list | tuple):
            pending.extend((child, depth + 1) for child in item)


def _require_clean_json(
    name: str, value: object, depth: int = 0, *, safe_ints: bool = True, key: str | None = None
) -> None:
    """Validate a stored JSON value: bounded nesting, clean string keys, and UTF-8-emittable string values.

    The depth guard keeps a pathological nested value from exhausting the Python stack (a raw RecursionError
    out of the typed API); the key check mirrors the identifier hygiene applied elsewhere; the value check
    rejects a lone surrogate that would store but then break any later UTF-8 encode of the retrieved object.

    @param name (str): the field name for error messages.
    @param value (object): the JSON-shaped value to validate.
    @param depth (int): the current nesting depth, for the recursion guard.
    @param safe_ints (bool): reject integers outside +/-(2**53 - 1), which JSON readers in other languages round.
    @param key (str | None): the top-level key the value sits under, named by the unsafe integer error.
    @return (None): nothing; raises ValidationError on excess depth, a non-string or control/surrogate key, a surrogate
        value, an unsafe integer, NaN or Infinity, a date or datetime, or any other non-JSON value.
    """
    if depth > _MAX_JSON_DEPTH:
        raise ValidationError(f"{name} is nested too deeply; keep it under {_MAX_JSON_DEPTH} levels")
    if isinstance(value, str):
        if _unstorable(value):
            raise ValidationError(f"{name} values cannot contain NUL or unpaired surrogate characters")
    elif value is None or isinstance(value, bool):
        return
    elif isinstance(value, int):
        if safe_ints and abs(value) > MAX_SAFE_INTEGER:
            raise _unsafe_integer(name, key)
    elif isinstance(value, float):
        if not math.isfinite(value):
            raise ValidationError(f"{name} cannot hold NaN or Infinity; use a finite number or a string")
        if safe_ints and value.is_integer() and abs(value) > MAX_SAFE_INTEGER:
            raise _unsafe_integer(name, key)
    elif isinstance(value, date):
        raise ValidationError(f"{name} cannot hold {type_name(value)} values; use an ISO 8601 string")
    elif isinstance(value, Mapping):
        for k, item in value.items():
            if not isinstance(k, str):
                raise ValidationError(f"{name} keys must be strings")
            if _has_control(k):
                raise ValidationError(f"{name} keys cannot contain control or surrogate characters")
            _require_clean_json(name, item, depth + 1, safe_ints=safe_ints, key=key if depth else k)
    elif isinstance(value, list | tuple):
        for item in value:
            _require_clean_json(name, item, depth + 1, safe_ints=safe_ints, key=key)
    else:
        raise ValidationError(f"{name} cannot hold {type_name(value)} values; use plain JSON")


def _unsafe_integer(name: str, key: str | None) -> ValidationError:
    """The error for an integer JSON readers in other languages would round, naming the key it sits under.

    @param name (str): the field name for the message.
    @param key (str | None): the top-level key the integer sits under, or None.
    @return (ValidationError): the error, with that key as its field when there is one.
    """
    target = "it" if key is None else repr(key)
    return ValidationError(f"{name} integer is outside the safe range; store {target} as a string", field=key or name)


def number_text(value: int | float) -> str:
    """Render a number the way the TypeScript port does in a message: whole numbers below 1e16 have no fraction.

    @param value (int | float): the number.
    @return (str): the text, such as 0, 2.5, or 1e+16.
    """
    try:
        number = float(value)
    except OverflowError:
        return "inf" if value > 0 else "-inf"
    if number.is_integer() and abs(number) < 1e16 and str(number) != "-0.0":
        return str(int(number))
    return repr(number)


def type_name(value: object) -> str:
    """Name a value's type the way the TypeScript port names it in errors.

    @param value (object): the value.
    @return (str): null, boolean, number, string, array, Date, object, or the class name.
    """
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, int | float):
        return "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list | tuple):
        return "array"
    if isinstance(value, date):
        return "Date"
    if isinstance(value, Mapping):
        return "object"
    return type(value).__name__


def _require_str(label: str, value: object, field: str | None = None) -> None:
    """Validate a value is a non-empty string with no control or surrogate characters.

    @param label (str): the field name for the error message.
    @param value (object): the value to check.
    @param field (str | None): the argument at fault, for the error's field; None takes the label's last word, unless
        that is id.
    @return (None): nothing; raises ValidationError when not a clean, non-empty string.
    """
    if field is None and (last := label.rsplit(" ", 1)[-1]) != "id":
        field = last
    if not isinstance(value, str):
        raise ValidationError(f"{label} must be a string, got {type_name(value)}", field=field)
    if _is_blank(value):
        raise ValidationError(f"{label} cannot be empty", field=field)
    _require_no_control(label, value, field)


def _require_unit(label: str, value: object, *, finite: bool = False, field: str | None = None) -> None:
    """Validate a value is a real number in the unit interval.

    @param label (str): the field name for the error message.
    @param value (object): the value to check.
    @param finite (bool): reject NaN and infinity with their own message before the range check.
    @param field (str | None): the argument at fault, for the error's field.
    @return (None): nothing; raises ValidationError when non-numeric or out of range.
    """
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise ValidationError(f"{label} must be a number, got {type_name(value)}", field=field)
    if finite and not math.isfinite(value):
        raise ValidationError(f"{label} must be a finite number", field=field)
    if not 0.0 <= value <= 1.0:
        raise ValidationError(f"{label} must be between 0 and 1, got {number_text(value)}", field=field)


def _require_namespace(value: object) -> None:
    """Validate a namespace: a non-empty string with no control characters and no leading or trailing whitespace.

    @param value (object): the namespace.
    @return (None): nothing; raises ValidationError on a bad namespace.
    """
    _require_str("namespace", value, "namespace")
    if value != value.strip():  # type: ignore[union-attr]
        raise ValidationError("namespace cannot start or end with whitespace", field="namespace")


def namespace_problem(value: str) -> str | None:
    """Check the rules a new namespace follows: no invisible character, NFC form, and at most 1024 bytes.

    @param value (str): a namespace that passed _require_namespace.
    @return (str | None): why a new namespace cannot have this name, or None when it can.
    """
    if _FORMAT.search(value) or _HIDDEN.search(value):
        return f"namespace {value!r} holds an invisible character; remove it"
    if normalize_text(value) != value:
        return f"namespace {value!r} is not in Unicode NFC form, so it would differ from the same text in NFC; use NFC"
    size = len(value.encode("utf-8"))
    if size > _MAX_ID_BYTES:
        return f"namespace is too long ({size} bytes); keep namespaces under {_MAX_ID_BYTES} bytes"
    return None


def _require_id_size(kind: str, oid: str) -> None:
    """Reject an id whose UTF-8 encoding exceeds the storable id size.

    @param kind (str): the object kind, for the message.
    @param oid (str): the id.
    @return (None): nothing; raises ValidationError on an oversized id.
    """
    size = len(oid.encode("utf-8"))
    if size > _MAX_ID_BYTES:
        raise ValidationError(f"{kind} id is too long ({size} bytes); keep ids under {_MAX_ID_BYTES} bytes")


def _require_no_control(label: str, value: str, field: str | None = None) -> None:
    """Reject text holding a control or surrogate character.

    @param label (str): the field name for the error message.
    @param value (str): the text to check.
    @param field (str | None): the argument at fault, for the error's field.
    @return (None): nothing; raises ValidationError when a control or surrogate character is present.
    """
    if _has_control(value):
        raise ValidationError(f"{label} cannot contain control or surrogate characters", field=field)


_WS = re.compile(r"\s+")
_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_MARK = LazyPattern(f"[{MARK_CLASS}]")
_FORMAT = LazyPattern(f"[{FORMAT_CLASS}]")
_PUNCT = LazyPattern(rf"[^{WORD_CLASS}\s{MARK_CLASS}{SYMBOL_CLASS}]+")
_SYMBOL = LazyPattern(f"[{SYMBOL_CLASS}]+")
_LEGAL_SPA = re.compile(r"(?<![^\s,])(?:SpA|S\.[Pp]\.A)\.?$")
_ALNUM = LazyPattern(f"[{ALNUM_CLASS}]")
_APOSTROPHE = LazyPattern(f"(?<=[{WORD_CLASS}{MARK_CLASS}])['\u2019](?=[{WORD_CLASS}])")
_HIDDEN = re.compile("[\u00ad\u17b4\u17b5\u200b\u2060\u3164\ufeff\uffa0]")
_TRADE_MARKS = re.compile("[\u00a9\u00ae\u2120\u2122]")
_HAN_KANA = (
    "\u3005\u3007\u3021-\u3029\u3038-\u303b\u3041-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff"
    "\U00020000-\U000323af"
)
_HAN_KANA_GAP = re.compile(f"(?<=[{_HAN_KANA}])\\s+(?=[{_HAN_KANA}])")
_NON_IDENT = LazyPattern(rf"[^{WORD_CLASS}{MARK_CLASS}]+")
_MAX_ID_BYTES = 1024
_ASCII_GAP = re.compile(r"[^0-9A-Za-z\x80-\U0010ffff]+")
_DOTTED = LazyPattern(
    rf"(?:(?<![{WORD_CLASS}{MARK_CLASS}])(?<![a-z]\.)|(?<=[{WORD_CLASS}{MARK_CLASS}][a-z]\.))(?:[a-z]\.)+[a-z]\.?$"
)
_SYMBOL_WORDS = (("+", " plus "), ("#", " sharp "), ("%", " percent "), ("!", " bang "))
_SIGN = LazyPattern(rf"(?<!\S)[-\u2212](?=[{DECIMAL_CLASS}])")
_SIGN_WORD = " minus "
_LEADING_DOT = LazyPattern(rf"(?<![{WORD_CLASS}{MARK_CLASS}.])\.(?=[{ALNUM_CLASS}])")
_DOT_WORD = " dot "
_CAMEL = re.compile(r"(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
_DIGIT_LETTER = re.compile(r"(?<=[0-9])(?=[A-Z])")
_ENTITY_SUFFIXES = frozenset(
    {
        "inc",
        "incorporated",
        "corp",
        "corporation",
        "co",
        "company",
        "ltd",
        "limited",
        "llc",
        "llp",
        "lp",
        "plc",
        "group",
        "holdings",
        "gmbh",
        "ag",
        "sa",
        "nv",
        "sas",
        "pty",
        "kk",
        "bv",
        "ab",
        "oy",
        "srl",
        "pvt",
        "the",
    }
)
_ORG_TYPES = frozenset(
    {
        "company",
        "organization",
        "organisation",
        "org",
        "corporation",
        "corp",
        "business",
        "firm",
        "institution",
        "agency",
        "employer",
        "vendor",
        "bank",
    }
)


def _hash(*parts: str | None) -> str:
    """A stable 24-hex-char digest of the given parts, order-sensitive.

    Uses a tagged, length-prefixed, NUL-separated encoding so ("a", "bc") and
    ("ab", "c") never collide, and None is distinct from the empty string.

    @param parts (str | None): the parts to hash, in order.
    @return (str): a 24-hex-char digest.
    """
    text = "".join("N\x00" if part is None else f"S{len(part)}\x00{part}\x00" for part in parts)
    return hashlib.blake2b(text.encode("utf-8"), digest_size=12).hexdigest()


def _is_mark(ch: str) -> bool:
    """Report whether a character is a Unicode 15.0 combining mark that is part of the word it follows.

    @param ch (str): one character.
    @return (bool): True for a nonspacing or spacing mark other than a variation selector.
    """
    return _MARK.match(ch) is not None


def _word_runs(text: str) -> list[str]:
    """Split text into its runs of letters and digits, each with the combining marks written on them.

    Invisible format characters, such as a soft hyphen or a word joiner, are dropped first, so a word they sit inside
    stays one run. A zero-width space separates runs, as it does words in Thai, Lao, Khmer, and Burmese.

    @param text (str): the text to split.
    @return (list[str]): the runs, in order; underscore, whitespace, punctuation, and symbols separate them.
    """
    runs: list[str] = []
    for part in _ASCII_GAP.split(text):
        runs.extend(
            [part] if part.isascii() else _NON_IDENT.sub("_", _FORMAT.sub("", part.replace("\u200b", " "))).split("_")
        )
    return [run for run in runs if run]


def normalize_text(value: str) -> str:
    """NFC-normalize text so an id, its stored field, and a filter argument share one byte form.

    @param value (str): the text to normalize.
    @return (str): the NFC-normalized text.
    """
    return unicodedata.normalize("NFC", value)


_F = TypeVar("_F", bound=Callable[..., Any])
_T = TypeVar("_T")


def _memo(fn: _F) -> _F:
    """Cache a pure id function on plain string arguments, calling it directly for any other argument.

    @param fn (_F): the pure function to cache; a raised error is never cached.
    @return (_F): the cached function with the same signature.
    """
    cached = lru_cache(maxsize=1 << 16)(fn)

    @wraps(fn)
    def call(*args: object, **kwargs: object) -> object:
        for arg in (*args, *kwargs.values()) if kwargs else args:
            if type(arg) is not str:
                return fn(*args, **kwargs)
        return cached(*args, **kwargs)

    return cast(_F, call)


@_memo
def clean_name(value: str) -> str:
    """Drop the invisible characters that never change how a name reads, then NFC-normalize and strip it.

    @param value (str): the name, alias, or type as given.
    @return (str): the text as stored; joiners, direction marks, and variation selectors stay, since they shape text.
    """
    return normalize_text(_HIDDEN.sub("", value)).strip()


def normalize_source_text(text: str) -> str:
    """Turn CRLF and lone CR into LF and drop one leading U+FEFF, so line endings and a BOM never make a new version.

    @param text (str): the source text.
    @return (str): the text as it is hashed and stored.
    """
    return text.removeprefix("\ufeff").replace("\r\n", "\n").replace("\r", "\n")


def _fold_name(value: str) -> str:
    """NFKC-normalize and casefold text, folding the Turkic dotted capital I to i, so name variants share one form.

    @param value (str): the text to fold.
    @return (str): the NFKC-normalized, casefolded text.
    """
    return unicodedata.normalize("NFKC", casefold(unicodedata.normalize("NFKC", value).replace("\u0130", "i")))


def preference_key(key: str) -> str:
    """Fold a preference key like a name, so case and width variants of one key match.

    @param key (str): the preference key.
    @return (str): the NFKC-normalized, casefolded key.
    """
    return _fold_name(key)


def _name_slug(text: str) -> str:
    """Fold a name with _fold_name, strip it, and turn runs of whitespace into single hyphens.

    @param text (str): the name to slugify.
    @return (str): the folded, hyphenated name.
    """
    return _WS.sub("-", _fold_name(text).strip())


def slug(text: str) -> str:
    """Lowercase ``text``, turn runs of whitespace into single hyphens, and NFC-normalize the result.

    @param text (str): the text to slugify.
    @return (str): the slugified text.
    """
    return normalize_text(_WS.sub("-", lower(text.strip())))


@_memo
def _is_org_type(type: str) -> bool:
    """Report whether an entity type gets organisation-style name canonicalisation.

    @param type (str): the entity type.
    @return (bool): True when the type is organisation-like.
    """
    return slug(normalize_text(type)) in _ORG_TYPES


def _spell_symbols(text: str) -> str:
    """Spell out the symbols a derived id keeps as words, so C++, C#, and C stay three names, and .NET and NET two.

    @param text (str): the text to spell out.
    @return (str): the text without trademark marks and NFKC-normalized, with +, #, %, !, a minus sign that starts a
        word before a digit, and a dot that starts a word, replaced by a word set apart by spaces, so the resolver sees
        the same dots and words as the id rule.
    """
    text = _LEADING_DOT.sub(_DOT_WORD, unicodedata.normalize("NFKC", _TRADE_MARKS.sub("", text)))
    text = _SIGN.sub(_SIGN_WORD, text)
    for symbol, word in _SYMBOL_WORDS:
        text = text.replace(symbol, word)
    return text


def _undot_suffix(match: re.Match[str]) -> str:
    """Join a dotted abbreviation that ends a name and spells a corporate suffix, so S.A. folds like SA.

    @param match (re.Match[str]): a run of single letters, each followed by a dot, at the end of the name.
    @return (str): the joined suffix, or the run unchanged when it spells no suffix.
    """
    joined = match.group().replace(".", "")
    return joined if joined in _ENTITY_SUFFIXES else match.group()


def _cut_legal_spa(name: str) -> str:
    """Cut the Italian legal form from the end of a name, only as written SpA, S.p.A., or S.P.A., so Day Spa keeps spa.

    @param name (str): the stripped name, before folding.
    @return (str): the name without the legal form, or unchanged when it has none or nothing else is left.
    """
    match = _LEGAL_SPA.search(name)
    return name[: match.start()] if match and _ALNUM.search(name[: match.start()]) else name


@_memo
def _canonical_name(type: str, name: str) -> str:
    """Canonicalise an entity name so cross-document surface variants collapse.

    @param type (str): the entity type, which scopes suffix and article stripping.
    @param name (str): the raw entity name.
    @return (str): the canonical hyphenated form; an apostrophe inside a word is dropped, so O'Reilly is oreilly, and a
        spelled word-leading dot stays one word with the word after it, so suffix stripping keeps .Co as dot-co. The
        Arabic tatweel, which only stretches a word, and spaces between Han or kana characters are dropped, so
        Japanese and Chinese names written with and without one share an id.
    """
    name = _FORMAT.sub("", name)
    stripped = _TRADE_MARKS.sub("", name).replace("\u0640", "").strip()
    folded = _APOSTROPHE.sub("", _fold_name(_cut_legal_spa(stripped) if _is_org_type(type) else stripped))
    folded = _HAN_KANA_GAP.sub("", folded)
    if _is_org_type(type):
        folded = _DOTTED.sub(_undot_suffix, folded)
    words: list[str] = []
    for i, part in enumerate(_LEADING_DOT.split(folded)):
        part_words = _PUNCT.sub(" ", _SYMBOL.sub(r" \g<0> ", _spell_symbols(part))).split()
        if i and part_words:
            part_words[0] = f"{_DOT_WORD.strip()}-{part_words[0]}"
        words.extend(part_words)
    if _is_org_type(type):
        if words and words[0] == "the":
            words = words[1:]
        while len(words) > 1 and words[-1] in _ENTITY_SUFFIXES:
            words = words[:-1]
    return "-".join(words) if words else _name_slug(name)


def _reject_type_colon(type: str) -> None:
    """Reject the id separator in a type. @param type (str): entity type. @return (None): nothing."""
    if ":" in type:
        raise ValidationError(
            f"entity type {type!r} cannot contain ':', which separates an entity id's type and name", field="type"
        )


@_memo
def entity_id(type: str, name: str) -> str:
    """``<type>:<canonical-name>``, so surface variants of one entity share an id.

    @param type (str): the entity type.
    @param name (str): the entity name.
    @return (str): the derived entity id.
    """
    _require_str("entity type", type)
    _require_str("entity name", name)
    _reject_type_colon(type)
    type = clean_name(type)
    return f"{slug(type)}:{_canonical_name(type, name)}"


@_memo
def _canonical_id(eid: _T) -> _T:
    """Canonicalise an entity id without validating it; text without a colon, or a non-string, is returned as is.

    @param eid (_T): the entity id as given.
    @return (_T): the canonical entity id, or eid unchanged when it has no colon or is not a string.
    """
    if not isinstance(eid, str) or ":" not in eid:
        return eid
    prefix, name = eid.split(":", 1)
    return cast(_T, f"{slug(prefix)}:{_name_slug(name)}")


def _require_entity_shape(eid: str) -> None:
    """Reject an entity id that is not 'type:name' with a non-empty type and name.

    @param eid (str): the entity id.
    @return (None): nothing; raises ValidationError on a malformed id.
    """
    if ":" not in eid:
        raise ValidationError(f"entity id must be 'type:name', e.g. 'person:jane', got {eid!r}; {FIND_HINT}")
    prefix_part, name_part = eid.split(":", 1)
    if not prefix_part.strip() or not name_part.strip():
        raise ValidationError(f"entity id must be 'type:name' with a non-empty prefix and name, got {eid!r}")


def canonical_entity_id(eid: str) -> str:
    """Canonicalise an explicit entity id the way entity_id shapes a derived one, so case and spacing variants match.

    The type prefix and the name part, split at the first colon, are each stripped and have whitespace runs turned
    into single hyphens. The prefix is lowercased and NFC-normalized, the name NFKC-normalized and casefolded.

    @param eid (str): the entity id as given.
    @return (str): the canonical entity id; raises ValidationError when it is not a 'type:name' string with a
        non-empty type and name.
    """
    _require_str("entity id", eid)
    eid = _canonical_id(eid)
    _require_entity_shape(eid)
    return eid


@_memo
def normalize_rel_type(type: str) -> str:
    """Canonicalise a relation type to UPPER_SNAKE so case, spacing, camelCase, and digit-letter variants collapse.

    @param type (str): the raw relation type.
    @return (str): the canonical relation type.
    """
    _require_str("relation type", type)
    normalized = upper(_NON_IDENT.sub("_", lower(_CAMEL.sub("_", normalize_text(type).strip()))).strip("_"))
    normalized = normalize_text(_DIGIT_LETTER.sub("_", normalized))
    if not normalized:
        raise ValidationError(
            "relation type cannot be empty; use a verb phrase, e.g. 'works at' or 'WORKS_AT'", field="type"
        )
    return normalized


@_memo
def relation_id(from_entity: str, type: str, to_entity: str) -> str:
    """A hash of the canonical entity ids and normalized relationship type.

    @param from_entity (str): the source entity id.
    @param type (str): the relationship type.
    @param to_entity (str): the target entity id.
    @return (str): the derived relation id.
    """
    _require_str("from_entity", from_entity)
    _require_str("to_entity", to_entity)
    return f"relation:{_hash(_canonical_id(from_entity), normalize_rel_type(type), _canonical_id(to_entity))}"


def preference_id(subject_entity: str, stance: str, key: str, value_entity: str) -> str:
    """A hash of the canonical entity ids, stance, and folded key.

    @param subject_entity (str): the subject entity id.
    @param stance (str): the preference stance.
    @param key (str): the preference dimension key.
    @param value_entity (str): the value entity id.
    @return (str): the derived preference id.
    """
    _require_str("subject_entity", subject_entity)
    _require_str("preference stance", stance)
    _require_str("preference key", key)
    _require_str("value_entity", value_entity)
    return (
        f"preference:{_hash(_canonical_id(subject_entity), stance, preference_key(key), _canonical_id(value_entity))}"
    )


def decision_id(actor_entity: str | None, title: str) -> str:
    """A hash of the canonical actor entity id and NFC-normalized title.

    @param actor_entity (str | None): the actor entity id, if any.
    @param title (str): the decision title.
    @return (str): the derived decision id.
    """
    if actor_entity is not None:
        _require_str("actor_entity", actor_entity)
    _require_str("decision title", title)
    return f"decision:{_hash(_canonical_id(actor_entity), normalize_text(title))}"


def profile_id(subject_entity: str) -> str:
    """The profile node ID for the canonical subject entity id. One profile per entity.

    @param subject_entity (str): the subject entity id.
    @return (str): the profile node id.
    """
    _require_str("subject_entity", subject_entity)
    return f"profile:{_canonical_id(subject_entity)}"


def source_node_id(source_id: str) -> str:
    """The internal source node ID, namespaced so it never collides with an entity id.

    @param source_id (str): the caller's source id.
    @return (str): the derived source node id.
    """
    _require_str("source_id", source_id)
    return f"source:{source_id}"


def source_version_id(source_id: str, content_hash: str) -> str:
    """A content-addressed ID for a version of a source.

    The ID is derived from the source id and a content digest, so re-inserting the
    same content reuses one version rather than minting a new one on every retry.

    @param source_id (str): the source id.
    @param content_hash (str): a digest of the source content.
    @return (str): the derived source version id.
    """
    _require_str("source_id", source_id)
    return f"sv:{_hash(source_id, content_hash)}"


def text_version_id(source_id: str, text: str, sizes: tuple[int, int] | None = None) -> str:
    """The version id of a source text, the one helper every text insert, check, and extractor builds it with.

    Text chunked at the default sizes keeps the id of its text alone; other sizes add the size and overlap to the
    digest, so the same text chunked another way is a version of its own.

    @param source_id (str): the source id.
    @param text (str): the source text.
    @param sizes (tuple[int, int] | None): the chunk size and overlap from chunk_sizes, or None for the defaults.
    @return (str): the derived source version id.
    """
    return source_version_id(source_id, text_digest(text, sizes))


def text_digest(text: str, sizes: tuple[int, int] | None = None) -> str:
    """The digest of a source text that text_version_id builds a version id from, the same for every source.

    @param text (str): the source text.
    @param sizes (tuple[int, int] | None): the chunk size and overlap from chunk_sizes, or None for the defaults.
    @return (str): the digest.
    """
    digest = content_hash(text.encode("utf-8"))
    return digest if sizes is None else content_hash(f"{digest}:{sizes[0]}:{sizes[1]}".encode())


def content_hash(content: bytes) -> str:
    """A stable digest of raw source content.

    @param content (bytes): the raw source content.
    @return (str): a stable digest.
    """
    return hashlib.blake2b(content, digest_size=12).hexdigest()


def chunk_id(source_version: str, index: int) -> str:
    """The ID of chunk ``index`` within a source version.

    @param source_version (str): the source version id.
    @param index (int): the chunk index.
    @return (str): the derived chunk id.
    """
    return f"{source_version}:chunk:{index}"


def evidence_id(
    target_id: str,
    source_id: str,
    source_version: str,
    chunk_id: str | None,
    quote: str | None,
    start_offset: int | None,
    end_offset: int | None,
) -> str:
    """The ID of one evidence record: a hash of the fact it supports and where in which source it was seen.

    @param target_id (str): the id of the entity or relation the evidence supports.
    @param source_id (str): the source id.
    @param source_version (str): the source version id.
    @param chunk_id (str | None): the chunk id, or None for source-level evidence.
    @param quote (str | None): the quoted text, or None.
    @param start_offset (int | None): the quote's start offset, or None.
    @param end_offset (int | None): the quote's end offset, or None.
    @return (str): the derived evidence id.
    """
    offsets = [None if o is None else str(o) for o in (start_offset, end_offset)]
    return f"evidence:{_hash(target_id, source_id, source_version, chunk_id, quote, *offsets)}"


def entity_merge_id(survivor_id: str, absorbed_id: str) -> str:
    """The id of the record of one entity merge: a hash of the surviving and the absorbed entity ids.

    @param survivor_id (str): the id of the entity that absorbed the other.
    @param absorbed_id (str): the id the absorbed entity would have had.
    @return (str): the derived merge record id.
    """
    _require_str("survivor_id", survivor_id)
    _require_str("absorbed_id", absorbed_id)
    return f"entitymerge:{_hash(survivor_id, absorbed_id)}"


def tombstone_id(kind: str, target_id: str, deleted_at: str) -> str:
    """The id of the record of one delete: a hash of the deleted kind and id and the time it was deleted.

    @param kind (str): "entity" or "relation".
    @param target_id (str): the deleted id.
    @param deleted_at (str): the delete time as stored ISO text.
    @return (str): the derived tombstone id.
    """
    return f"tombstone:{_hash(kind, target_id, deleted_at)}"


def embedding_id(entity_id: str) -> str:
    """The id of the node that stores an entity's embedding vector.

    @param entity_id (str): the entity id.
    @return (str): the embedding node id.
    """
    return f"entityembedding:{entity_id}"


def embedding_key(model: str | None, text: str) -> str:
    """A digest of the embedder model and the embedded text, so a stored vector is reused only for both unchanged.

    @param model (str | None): the embedder's model name, or None when it names none.
    @param text (str): the embedded text.
    @return (str): the digest.
    """
    return _hash(model, text)


RESERVED_ID_PREFIXES = frozenset(
    {
        "relation",
        "preference",
        "decision",
        "decisionstep",
        "profile",
        "source",
        "sv",
        "evidence",
        "entitymerge",
        "tombstone",
        "entityembedding",
    }
)


def merge_entry_id(merge_id: str, kind: str, seq: int) -> str:
    """The id of one source or rewrite row of a merge record: the merge id, the kind, and its position.

    @param merge_id (str): the merge record id.
    @param kind (str): "source" or "rewrite".
    @param seq (int): the row's position among the record's rows of that kind.
    @return (str): the entry node id.
    """
    return f"{merge_id}:{kind}:{seq}"


def step_id(trace_id: str, order: int) -> str:
    """The id of a decision step node, in the reserved "decisionstep:" namespace.

    @param trace_id (str): the decision trace id.
    @param order (int): the step's position in the trace.
    @return (str): the step node id.
    """
    return f"decisionstep:{trace_id}:step:{order}"


def trace_of_step(sid: str) -> str:
    """The decision trace id a step node id belongs to.

    @param sid (str): the step node id.
    @return (str): the trace id.
    """
    return sid[len("decisionstep:") :].rsplit(":step:", 1)[0]


def quote_label(name: str) -> str:
    """Render ``name`` as a Cypher label, backtick-quoting when it is not a plain identifier.

    Internal backticks are doubled, as Cypher requires.

    @param name (str): the label or type name to render.
    @return (str): the rendered Cypher label.
    """
    if not name or not name.strip():
        raise ValidationError("label / type names cannot be empty")
    if _IDENT.fullmatch(name):
        return name
    escaped = name.replace("`", "``")
    return f"`{escaped}`"


quote_reltype = quote_label


def require_identifier(name: str, what: str = "property name") -> str:
    """Validate that a key or column is a plain identifier before it is interpolated into a query.

    @param name (str): the property key or order_by column to check.
    @param what (str): the field label used in the error message.
    @return (str): the validated name, unchanged.
    """
    if not _IDENT.fullmatch(name):
        raise ValidationError(f"{what} {name!r} must be a plain identifier of letters, digits, and underscores")
    return name
