import math
import re
from collections.abc import Mapping

from .errors import StoreError, ValidationError
from .ids import MAX_SAFE_INTEGER

__all__ = [
    "CYPHER_MAX_ROWS",
    "CYPHER_TIMEOUT",
    "blank_lexical_tokens",
    "check_cypher_limits",
    "check_run_limits",
    "cypher_rows_error",
    "cypher_timeout_error",
    "cypher_writes",
    "lexical_problem",
    "referenced_params",
    "timeout_ms",
]

CYPHER_TIMEOUT = 30.0
CYPHER_MAX_ROWS = 10_000

_ODD_LINE_END = re.compile("[\r\x0b\x0c\x1c\x1d\x1e\x85\u2028\u2029]")
_STRING_PREFIX = re.compile(r"(?:@|(?<![A-Za-z0-9_])[sS])\Z")
_REFUSED = "run_cypher is read-only and refuses a query that engines can read in different ways: "
_UNCLOSED = _REFUSED + "close the string, backtick name, or block comment that has no end"
_STARRED = _REFUSED + "end the block comment with a single '*' before the '/', not with '**/'"
_LINE_COMMENT = _REFUSED + "end the // comment with \\n or \\r\\n and take other line break characters out of it"
_PREFIXED = _REFUSED + "remove the s or @ before the quote and join text with + or pass it as a parameter"
_BLANK = "\x00"
_KEYWORD = r"(?:CREATE|INSERT|MERGE|DELETE|SET|REMOVE|DROP|COPY|IMPORT)(?!\w)"
_EXPECTS_VALUE = (
    r"(?:[=<>+\-/%^(,\[:]|(?<![\w.$])(?:AS|RETURN|WITH|WHERE|AND|OR|XOR|NOT|IN|BY|DISTINCT|UNWIND|YIELD|CASE|WHEN|THEN"
    r"|ELSE|LIMIT|SKIP|CONTAINS)(?!\w))"
)
_WRITE = re.compile(rf"(?i){_EXPECTS_VALUE}\s*{_KEYWORD}|(?<![\w.$])(?P<write>{_KEYWORD})(?=[\s\x00]*[\w(\x00])")
_MAX_QUERY_BYTES = 65_536
_MAX_QUERY_DEPTH = 32
_OPENERS = {"(": ")", "[": "]", "{": "}"}
_PARAM_REF = re.compile(r"\$(\w+)")


def blank_lexical_tokens(query: str) -> str:
    """Blank strings, quoted identifiers, and comments; leave an unterminated token visible.

    @param query (str): the raw Cypher statement.
    @return (str): the query with each lexical token replaced by one NUL character.
    """
    return _lex(query)[0]


def referenced_params(query: str, params: Mapping[str, object] | None) -> list[str]:
    """List the $name parameters a raw query references outside literals and comments, and check each is supplied.

    @param query (str): the raw Cypher statement.
    @param params (Mapping[str, object] | None): the supplied parameters, or None.
    @return (list[str]): the referenced names, in order; raises ValidationError naming any that is missing.
    """
    given = params or {}
    referenced = list(dict.fromkeys(_PARAM_REF.findall(blank_lexical_tokens(query))))
    missing = [name for name in referenced if name not in given]
    if missing:
        noun = "parameter" if len(missing) == 1 else "parameters"
        raise ValidationError(f"missing {noun} {', '.join(f'${name}' for name in missing)}")
    return referenced


def lexical_problem(query: str) -> str | None:
    """Find a string, quoted identifier, or comment that the supported engines do not all end at the same place.

    @param query (str): the raw Cypher statement.
    @return (str | None): the error message for the last one, or None when every engine reads the same tokens.
    """
    return _lex(query)[1]


def _lex(query: str) -> tuple[str, str | None]:
    """Blank the lexical tokens and note one that engines read differently.

    @param query (str): the raw Cypher statement.
    @return (tuple[str, str | None]): the blanked query, and the error message for a token whose end is ambiguous.
    """
    out: list[str] = []
    problem: str | None = None
    i, n = 0, len(query)
    while i < n:
        ch = query[i]
        if ch in "'\"":
            if _STRING_PREFIX.search(query[max(0, i - 2) : i]):
                problem = _PREFIXED
            j = i + 1
            while j < n:
                if query[j] == "\\":
                    j += 2
                    continue
                if query[j] == ch:
                    j += 1
                    break
                j += 1
            else:
                break
            out.append(_BLANK)
            i = j
        elif ch == "`":
            j = i + 1
            while j < n:
                if query[j] == "`":
                    if j + 1 < n and query[j + 1] == "`":
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            else:
                break
            out.append(_BLANK)
            i = j
        elif ch == "/" and i + 1 < n and query[i + 1] == "*":
            end = query.find("*/", i + 2)
            if end == -1:
                break
            if query[i + 2 : end].endswith("*"):
                problem = _STARRED
            out.append(_BLANK)
            i = end + 2
        elif ch == "/" and i + 1 < n and query[i + 1] == "/":
            j = i + 2
            while j < n and query[j] not in "\r\n":
                j += 1
            if _ODD_LINE_END.search(query[i:j]) or (query[j : j + 1] == "\r" and query[j + 1 : j + 2] != "\n"):
                problem = _LINE_COMMENT
            out.append(_BLANK)
            i = j
        else:
            out.append(ch)
            i += 1
    if i < n:
        out.append(query[i:])
        problem = _UNCLOSED
    return "".join(out), problem


def cypher_writes(query: str) -> bool:
    """Tell whether a query names a clause that writes, for backends that report no write counters.

    A write keyword counts only where it starts a clause: not where a value is expected, as a variable or alias of that
    name is, and only when its target follows.

    @param query (str): the raw Cypher statement.
    @return (bool): True when a write clause stands outside strings and comments.
    """
    return any(m["write"] for m in _WRITE.finditer(blank_lexical_tokens(query)))


def check_cypher_limits(query: str) -> None:
    """Reject queries over the raw Cypher size or delimiter nesting limit.

    @param query (str): the raw Cypher statement.
    @return (None): returns if the query is within both limits.
    """
    if len(query) > _MAX_QUERY_BYTES or len(query.encode("utf-8", errors="surrogatepass")) > _MAX_QUERY_BYTES:
        raise ValidationError(
            f"query exceeds the maximum length of {_MAX_QUERY_BYTES} UTF-8 bytes",
            code="cypher_query_limit",
            field="query",
        )
    closers: list[str] = []
    for char in blank_lexical_tokens(query):
        if char in _OPENERS:
            closers.append(_OPENERS[char])
            if len(closers) > _MAX_QUERY_DEPTH:
                raise ValidationError(
                    f"query exceeds the maximum nesting depth of {_MAX_QUERY_DEPTH}",
                    code="cypher_query_limit",
                    field="query",
                )
        elif closers and char == closers[-1]:
            closers.pop()


def check_run_limits(timeout: object, max_rows: object, prefix: str = "") -> None:
    """Reject a run_cypher timeout that is not a positive number of seconds or a row cap that is not a positive integer.

    @param timeout (object): the timeout in seconds.
    @param max_rows (object): the most rows the query may return.
    @param prefix (str): prepended to each name, "cypher_" for the graph options.
    @return (None): returns if both are valid.
    """
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not 0 < timeout < math.inf:
        raise ValidationError(
            f"{prefix}timeout must be a positive number of seconds, got {timeout!r}", field=f"{prefix}timeout"
        )
    if (
        isinstance(max_rows, bool)
        or not isinstance(max_rows, (int, float))
        or (isinstance(max_rows, float) and not max_rows.is_integer())
        or not 1 <= max_rows <= MAX_SAFE_INTEGER
    ):
        raise ValidationError(
            f"{prefix}max_rows must be a positive integer, got {max_rows!r}", field=f"{prefix}max_rows"
        )


def timeout_ms(timeout: float) -> int:
    """Convert a timeout in seconds to whole milliseconds, at least 1 so it never reads as no timeout.

    @param timeout (float): the timeout in seconds.
    @return (int): the timeout in milliseconds.
    """
    return min(max(1, math.ceil(min(timeout * 1000, MAX_SAFE_INTEGER))), MAX_SAFE_INTEGER)


def cypher_timeout_error(timeout: float) -> StoreError:
    """Build the error for a run_cypher query stopped at its timeout.

    @param timeout (float): the timeout in seconds.
    @return (StoreError): the error to raise.
    """
    return StoreError(
        f"run_cypher stopped the query at its timeout of {float(timeout)!r} seconds",
        code="cypher_run_limit",
        field="timeout",
    )


def cypher_rows_error(max_rows: int) -> StoreError:
    """Build the error for a run_cypher query that returns more rows than its cap.

    @param max_rows (int): the row cap.
    @return (StoreError): the error to raise.
    """
    return StoreError(
        f"run_cypher stopped the query at its max_rows cap of {int(max_rows)} rows",
        code="cypher_run_limit",
        field="max_rows",
    )
