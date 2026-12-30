from __future__ import annotations

import logging
import os
import sys
from collections.abc import Mapping
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

from .errors import ValidationError
from .ids import number_text

OUTPUTS = ("auto", "json", "text")
COLORS = ("auto", "always", "never")
_STYLES = {"bold": "1", "dim": "2", "red": "31", "green": "32", "yellow": "33", "cyan": "36", "error": "1;31"}
_STATUS_STYLES = {
    "added": "green",
    "created": "green",
    "ready": "green",
    "updated": "yellow",
    "moved": "yellow",
    "removed": "red",
    "failed": "red",
    "not ready": "red",
}
_STATUSES = ("added", "updated", "moved", "removed", "failed", "unchanged")
_CHANGES = ("created", "updated", "unchanged")
_RECORDS = ("entities", "relations", "preferences", "decisions")
_LOWEST = 10


def write_stderr(line: str) -> None:
    """Write a line the user must see to the current stderr, or nothing when the process has none.

    @param line (str): the line, without its newline.
    @return (None): nothing.
    """
    if sys.stderr is not None:
        sys.stderr.write(f"{line}\n")
        sys.stderr.flush()


def write_note(text: str) -> None:
    """Write a note on stderr, turning off a stderr that cannot be written so the command still ends as it would.

    @param text (str): the note, without its "note:" label.
    @return (None): nothing.
    """
    try:
        write_stderr(f"note: {text}")
    except (OSError, ValueError):
        sys.stderr = open(os.devnull, "w", encoding="utf-8", errors="backslashreplace")  # noqa: SIM115


def output_mode(flag: str | None, env: str | None, tty: bool) -> str:
    """Resolve --output, else SELFGRAPH_OUTPUT, else auto, to json or text."""
    mode = flag or env or "auto"
    if mode not in OUTPUTS:
        raise ValidationError(
            f"output must be one of {', '.join(OUTPUTS)}, got {mode!r}", code="invalid_setting", field="output"
        )
    return ("text" if tty else "json") if mode == "auto" else mode


def log_level(env: str | None) -> int | None:
    """Resolve SELFGRAPH_LOG_LEVEL (debug, info, warning, or error, in any case) to a logging level, None when unset."""
    if not env:
        return None
    if env.lower() not in ("debug", "info", "warning", "error"):
        raise ValidationError(
            f"log_level must be one of debug, info, warning, error, got {env!r}",
            code="invalid_setting",
            field="log_level",
        )
    return logging.getLevelName(env.upper())


def color_on(flag: str | None, env: Mapping[str, str], tty: bool) -> bool:
    """Whether to color a stream: --color, else NO_COLOR, else FORCE_COLOR, else a terminal whose TERM is not dumb."""
    if flag in ("always", "never"):
        return flag == "always"
    if env.get("NO_COLOR"):
        return False
    if env.get("FORCE_COLOR"):
        return env["FORCE_COLOR"] != "0"
    return tty and env.get("TERM") != "dumb"


def paint(text: str, style: str | None, color: bool) -> str:
    """Wrap text in an ANSI style when color is on."""
    return f"\x1b[{_STYLES[style]}m{text}\x1b[0m" if color and style else text


def _count(n: int, noun: str) -> str:
    """Count a noun, such as "1 hit" or "2 entities"."""
    plural = noun[:-1] + "ies" if noun.endswith("y") else noun + "s"
    return f"{n} {noun if n == 1 else plural}"


def _tally(counts: Mapping[str, int], order: tuple[str, ...], color: bool) -> str:
    """List the nonzero counts in a fixed order, such as "2 added, 1 unchanged"."""
    return ", ".join(f"{counts[k]} {paint(k, _STATUS_STYLES.get(k), color)}" for k in order if counts.get(k))


def _score(value: float) -> str:
    """Format a score with three decimals, rounding halves away from zero as both SDKs do."""
    return str(Decimal(value + 0.0).quantize(Decimal("0.001"), rounding=ROUND_HALF_UP))


def _record_line(item: object, color: bool) -> str | None:
    """One line for an entity, a relation, or an evidence record, or None for anything else."""
    if isinstance(item, dict) and "source_version" in item and "quote" in item and "id" not in item:
        quote = "" if item["quote"] is None else '  "' + item["quote"] + '"'
        return f"{paint(item['source_id'] or '', 'cyan', color)}  {item['source_version'] or ''}{quote}"
    if not isinstance(item, dict) or not isinstance(item.get("id"), str) or "type" not in item:
        return None
    if "from_entity" in item and "to_entity" in item:
        retired = "" if item.get("is_current", True) else "  " + paint("(retired)", "dim", color)
        edge = f"{item['from_entity']} -[{item['type']}]-> {item['to_entity']}"
        return f"{paint(item['id'], 'cyan', color)}  {edge}{retired}"
    if "name" in item:
        return f"{paint(item['id'], 'cyan', color)}  {item['name']}  ({item['type']})"
    return None


def _search(data: dict[str, Any], quiet: bool, color: bool) -> list[str]:
    """Render a search result: one line per hit with kind, id or source, score, and matched terms or linking name."""
    hits = data["hits"]
    if quiet:
        return [hit["id"] for hit in hits]
    lines = []
    for hit in hits:
        label = hit["passage"]["source_id"] if hit.get("passage") else hit["id"]
        parts = [paint(hit["kind"].ljust(7), "dim", color), paint(label, "cyan", color), _score(hit["score"])]
        why = ", ".join(hit.get("matched") or ()) or (f"via {hit['via']['name']}" if hit.get("via") else "")
        lines.append("  ".join([*parts, why] if why else parts))
    lines.append(_count(len(hits), "hit"))
    return lines + ([f"reason: {data['reason']}"] if data.get("reason") else [])


def _diff_counts(entry: dict[str, Any]) -> Mapping[str, int] | None:
    """The added, kept, and retired relation counts of a source or file, or None when it has no diff."""
    diff = entry.get("source_diff")
    if diff is None:
        return None
    return (entry.get("counts") or {}).get("source_diff") or {k: len(diff[k]) for k in ("added", "kept", "retired")}


def moved_name(source_id: str, moved_from: str | None) -> str:
    """The name a line gives a source, such as "b.md from a.md" for a moved one."""
    return source_id if moved_from is None else f"{source_id} from {moved_from}"


def _changed(status: str, name: str, counts: Mapping[str, int] | None, color: bool) -> str:
    """One line for a changed source or file, such as "added a.md (2 added, 0 kept, 0 retired)"."""
    tail = "" if counts is None else f" ({counts['added']} added, {counts['kept']} kept, {counts['retired']} retired)"
    return f"{paint(status, _STATUS_STYLES.get(status), color)} {name}{tail}"


def _sync(data: dict[str, Any], quiet: bool, color: bool) -> list[str]:
    """Render a sync result: one line per changed source and a total line."""
    changed = [s for s in data["sources"] if s["status"] != "unchanged"]
    if quiet:
        return [s["source_id"] for s in changed]
    statuses = {k: sum(s["status"] == k for s in data["sources"]) for k in _STATUSES}
    statuses["unchanged"] += (data.get("counts") or {}).get("unchanged", 0)
    count = sum(statuses.values())
    lines = [
        _changed(s["status"], moved_name(s["source_id"], s.get("moved_from")), _diff_counts(s), color) for s in changed
    ]
    return [
        *lines,
        f"{_count(count, 'source')}: {_tally(statuses, _STATUSES, color)}" if count else _count(0, "source"),
    ]


def _code(data: dict[str, Any], quiet: bool, color: bool) -> list[str]:
    """Render a code index result: one line per changed file and a total line."""
    changed = [f for f in data["files"] if f["status"] != "unchanged"]
    if quiet:
        return [f["path"] for f in changed]
    totals = data["totals"]
    head = _count(sum(totals["files"].values()), "file")
    tally = _tally(totals["files"], _STATUSES, color)
    reasons = sorted(totals["skipped_by_reason"].items(), key=lambda item: (-item[1], item[0]))
    because = ", ".join(f"{n} {reason}" for reason, n in reasons)
    skipped = f", {totals['skipped']} skipped ({because})" if totals["skipped"] else ""
    made = f"{_count(totals['entities'], 'entity')}, {_count(totals['relations'], 'relation')}"
    lines = [_changed(f["status"], f["path"], _diff_counts(f), color) for f in changed]
    return [*lines, f"{head}{': ' + tally if tally else ''}{skipped}; {made}"]


def _readiness(data: dict[str, Any], quiet: bool, color: bool) -> list[str]:
    """Render a readiness report: ready or not and why, the counts, and one line per lint issue."""
    where = f"namespace {data['namespace']} on {data['store']}"
    counts = data.get("counts") or {}
    held = [_count(counts[k], noun) for k, noun in (("entities", "entity"), ("relations", "relation")) if k in counts]
    if data["ready"]:
        head = f"{paint('ready', 'green', color)}: {', '.join([where, *held])}"
    elif not data["reachable"]:
        head = f"{paint('not ready', 'red', color)}: the store is unreachable: {data.get('error')}"
    else:
        head = f"{paint('not ready', 'red', color)}: {where} holds no entities"
    if quiet:
        return [head]
    return [head, *(f"lint {issue['code']}: {issue['count']}" for issue in data.get("lint") or [])]


def _doctor(data: dict[str, Any], quiet: bool, color: bool) -> list[str]:
    """Render a doctor report: one line per check with its fix below; quiet lists only the checks that failed."""
    lines = []
    for row in data["checks"]:
        if quiet and row["status"] != "fail":
            continue
        status = paint(row["status"].ljust(4), {"ok": "green", "warn": "yellow", "fail": "red"}[row["status"]], color)
        lines += [f"{status}  {row['name']}: {row['detail']}", *([f"      fix: {row['fix']}"] if row["fix"] else [])]
    return lines


def _cut(data: dict[str, Any]) -> str:
    """The suffix that says a read was cut short, or "" for a complete one."""
    return ", truncated" if data.get("truncated") else ""


def _neighbors(data: dict[str, Any], quiet: bool, color: bool) -> list[str]:
    """Render a neighbors result: one line per entity with its distance, then the count and whether it was cut."""
    found = data["neighbors"]
    if quiet:
        return [n["entity"]["id"] for n in found]
    lines = [f"{n['distance']}  {_record_line(n['entity'], color)}" for n in found]
    return [*lines, _count(len(found), "entity") + _cut(data)]


def _path(data: dict[str, Any], quiet: bool, color: bool) -> list[str]:
    """Render a path result: the start, then one line per hop with the relation it follows, then the hop count."""
    if not data["found"]:
        return [] if quiet else [f"no path from {data['start']['id']} to {data['end']['id']}{_cut(data)}"]
    if quiet:
        return [data["start"]["id"], *(step["entity"]["id"] for step in data["steps"])]
    lines = [_record_line(data["start"], color) or data["start"]["id"]]
    for step in data["steps"]:
        kind = step["relation"]["type"]
        arrow = f"-[{kind}]->" if step["direction"] == "out" else f"<-[{kind}]-"
        lines.append(f"  {arrow} {_record_line(step['entity'], color)}")
    return [*lines, _count(len(data["steps"]), "hop") + _cut(data)]


def _retrieved(data: dict[str, Any], quiet: bool) -> list[str]:
    """Render a retrieve result: its context text, then how many entities and relations it holds."""
    held = data["subgraph"]
    if quiet:
        return [item["id"] for key in ("entities", "relations") for item in held.get(key) or []]
    counts = (
        f"{_count(len(held.get('entities') or []), 'entity')}, {_count(len(held.get('relations') or []), 'relation')}"
    )
    return [*filter(None, [data["context"]]), counts + _cut(data)]


def _namespaces(data: dict[str, Any], quiet: bool, color: bool) -> list[str]:
    """Render a namespace listing: one line per namespace with its counts, marking the active one."""
    if quiet:
        return [n["namespace"] for n in data["namespaces"]]
    lines = []
    for n in data["namespaces"]:
        active = "  " + paint("(active)", "green", color) if n["namespace"] == data["active"] else ""
        counts = f"{_count(n['entities'], 'entity')}, {_count(n['relations'], 'relation')}"
        lines.append(f"{paint(n['namespace'], 'cyan', color)}  {counts}{active}")
    return lines or [f"no namespace holds data; active: {data['active']}"]


def _changes(items: list[dict[str, Any]], at: str) -> dict[str, int]:
    """Count the records created, updated, and left unchanged, from their timestamps when a merge set no outcome."""
    counts: dict[str, int] = dict.fromkeys(_CHANGES, 0)
    for item in items:
        new = item.get("created_at") == at
        edited = new or item.get("updated_at") == at
        stamped = "created" if new and item.get("revision", 1) == 1 else "updated" if edited else "unchanged"
        counts[item.get("outcome") or stamped] += 1
    return counts


def _insert(data: dict[str, Any], quiet: bool, color: bool) -> list[str]:
    """Render an insert result: the source, and how many records it created, updated, and left unchanged."""
    if quiet:
        return [item["id"] for key in _RECORDS for item in data.get(key) or []]
    lines = [f"source {data['source_id']} ({data['source_version']})"] if data.get("source_id") else []
    for key in _RECORDS:
        items = data.get(key) or []
        if items or key in ("entities", "relations"):
            lines.append(f"{key}: {_tally(_changes(items, data['created_at']), _CHANGES, color) or 'none'}")
    if data.get("held"):
        lines.append(f"held: {_count(len(data['held']), 'fact')} whose quote failed the check")
    retired = (data.get("source_diff") or {}).get("retired") or []
    return lines + ([f"retired: {_count(len(retired), 'relation')}"] if retired else [])


def _plan_item(item_id: str, detail: dict[str, Any] | None, color: bool) -> str:
    """One entity or relation of a maintenance plan: its id, then its name and type or its endpoints and type."""
    if detail is None:
        return paint(item_id, "cyan", color)
    if "from_entity" in detail:
        return f"{paint(item_id, 'cyan', color)}  {detail['from_entity']} -[{detail['type']}]-> {detail['to_entity']}"
    return f"{paint(item_id, 'cyan', color)}  {detail['name']}  ({detail['type']})"


def _decay(data: dict[str, Any], quiet: bool, color: bool) -> list[str]:
    """Render a decay result: the counts scored and written, then the lowest scored entities and relations."""
    entities, relations = data["entities"], data["relations"]
    head = f"decay as of {data['now']}, half life {number_text(data['half_life_days'])} days: "
    head += f"{_count(len(entities), 'entity')}, {_count(len(relations), 'relation')} scored"
    if not data["dry_run"]:
        head += f", {data['updated_entities']} entity and {data['updated_relations']} relation scores written"
    lines = [head]
    if quiet:
        return lines
    for key, noun in (("entities", "entity"), ("relations", "relation")):
        scores, details = data[key], data.get(f"{noun}_details") or {}
        lowest = sorted(scores, key=lambda i: (scores[i], i))[:_LOWEST]
        if lowest:
            lines.append(f"lowest {key}:")
        lines += [f"  {_score(scores[i])}  {_plan_item(i, details.get(i), color)}" for i in lowest]
    return lines


def _prune(data: dict[str, Any], quiet: bool, color: bool) -> list[str]:
    """Render a prune result: what it removes or would remove and why, then what it keeps and trims."""
    entities, relations = data["entity_ids"], data["relation_ids"]
    if quiet:
        return [*entities, *relations]
    verb = "would remove" if data["dry_run"] else "removed"
    lines = [f"prune {verb} {_count(len(entities), 'entity')}, {_count(len(relations), 'relation')}"]
    for key, ids in (("entity_details", entities), ("relation_details", relations)):
        details = data.get(key) or {}
        for i in ids:
            matched = (details.get(i) or {}).get("matched")
            tail = f"  [{', '.join(matched)}]" if matched else ""
            lines.append(f"- {_plan_item(i, details.get(i), color)}{tail}")
    kept = (
        (len(data["certified"]), "certified relation", "kept"),
        (len(data["decision_steps"]), "decision step relation", "kept"),
        (len(data["merge_ids"]), "merge record", "lost"),
        (len(data["retired_versions"]), "relation", "trimmed"),
    )
    lines += [f"{_count(n, noun)} {done}" for n, noun, done in kept if n]
    return lines + ([f"note: {data['note']}"] if data.get("note") else [])


def _records(data: object, quiet: bool, color: bool) -> list[str] | None:
    """Render an entity, a relation, a list or page of them, one line each, else None; quiet lists any result's ids."""
    page = data if isinstance(data, dict) and set(data) == {"items", "next_cursor"} else None
    cursor = page["next_cursor"] if page is not None else None
    items = page["items"] if page is not None else data if isinstance(data, list) else [data]
    if quiet:
        return [item["id"] for item in items if isinstance(item, dict) and isinstance(item.get("id"), str)]
    lines = [_record_line(item, color) for item in items]
    if any(line is None for line in lines) or (page is None and not lines):
        return None
    rows = [line for line in lines if line is not None] or [_count(0, "item")]
    return rows + ([f"next cursor: {cursor}"] if cursor else [])


def summary(data: object, *, verbose: int = 0, quiet: bool = False, color: bool = False) -> str | None:
    """Render a command's JSON result as a short text summary, or None when the result has no summary."""
    lines: list[str] | None = None
    logged = False
    if isinstance(data, dict) and "hits" in data and "query" in data:
        lines = _search(data, quiet, color)
    elif isinstance(data, dict) and isinstance(data.get("sources"), list):
        lines, logged = _sync(data, quiet, color), True
    elif isinstance(data, dict) and "files" in data and "totals" in data:
        lines, logged = _code(data, quiet, color), True
    elif isinstance(data, dict) and "ready" in data and "reachable" in data:
        lines = _readiness(data, quiet, color)
    elif isinstance(data, dict) and set(data) == {"ok", "checks"}:
        lines = _doctor(data, quiet, color)
    elif isinstance(data, dict) and "source_version" in data and isinstance(data.get("entities"), list):
        lines, logged = _insert(data, quiet, color), True
    elif isinstance(data, dict) and "half_life_days" in data and isinstance(data.get("entities"), dict):
        lines = _decay(data, quiet, color)
    elif isinstance(data, dict) and "entity_ids" in data and "retired_versions" in data:
        lines = _prune(data, quiet, color)
    elif isinstance(data, dict) and "neighbors" in data and "truncated" in data:
        lines = _neighbors(data, quiet, color)
    elif isinstance(data, dict) and "steps" in data and "found" in data:
        lines = _path(data, quiet, color)
    elif isinstance(data, dict) and "context" in data and "subgraph" in data:
        lines = _retrieved(data, quiet)
    elif isinstance(data, dict) and "namespaces" in data and "active" in data:
        lines = _namespaces(data, quiet, color)
    else:
        lines = _records(data, quiet, color)
    if lines is None:
        return None
    if verbose and not quiet and isinstance(data, dict):
        warnings = [] if logged else data.get("warnings") or []
        lines += [f"{paint('warning', 'yellow', color)}: {w['code']}: {w['message']}" for w in warnings]
        tiers = data.get("tiers") or {}
        lines += [f"tiers: {', '.join(f'{k}={tiers[k]}' for k in sorted(tiers))}"] if tiers else []
    return "\n".join(lines)
