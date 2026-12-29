import itertools
from datetime import date, datetime, timedelta, timezone

import pytest
from helpers import cli, fresh_graph, instant, mcp_session, run

import selfgraph.client as client_module
from selfgraph import ValidationError, _ops
from selfgraph._ops import parse_as_of, parse_time
from selfgraph._serde import from_iso
from selfgraph.cli import build_parser, main
from selfgraph.extraction.extractor import _lenient_event_time

AT = datetime(2026, 1, 15, 12, 0, tzinfo=timezone.utc)
REL = "is not a relative time, which is a positive whole number of m (minutes), h (hours), d (days), or w (weeks) before now, such as 7d"
REJECTED = [" 7d", "7d ", "1.5d", "7", "d", "7d\n", "\u0667d", "202", "2021Z", "2021-06T09", "2021-13", "soon"]
NAMED = {
    "0d": "is not a relative time",
    "00m": "is not a relative time",
    "-1d": "is not a relative time",
    "+1d": "is not a relative time",
    "7 d": "is not a relative time",
    "7D": "is not a relative time",
    "7M": "is not a relative time",
    "7mo": "is not a relative time",
    "1y": "is not a relative time",
    "now": "is not a relative time",
    "0000": "has a year out of range; years run from 0001 to 9999",
    "10000-01-01": "has a year out of range; years run from 0001 to 9999",
    "2024-02-30": "names a day that does not exist; month 02 of 2024 has 29 days",
    "2023-02-29": "names a day that does not exist; month 02 of 2023 has 28 days",
    "1700000000": "looks like a Unix timestamp, which is not read",
}


def stepping_clock(monkeypatch):
    """Make each read of the clock an hour later than the last, so two reads in one call would disagree.

    @param monkeypatch (pytest.MonkeyPatch): the fixture that patches the clock.
    @return (None): nothing; the clock starts at AT.
    """
    ticks = (AT + timedelta(hours=n) for n in itertools.count())
    for module in (client_module, _ops):
        monkeypatch.setattr(module, "now", lambda: next(ticks))


def ann_graph():
    g = fresh_graph("relative")
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}]}))
    run(g.insert.facts({"entities": [{"type": "Company", "name": "Globex"}]}))
    return g


def test_each_unit_counts_back_from_the_given_now():
    assert parse_time("90m", "since", AT) == AT - timedelta(minutes=90)
    assert parse_time("2h", "since", AT) == AT - timedelta(hours=2)
    assert parse_time("7d", "since", AT) == AT - timedelta(days=7)
    assert parse_time("1w", "since", AT) == AT - timedelta(weeks=1)
    assert parse_time("007d", "since", AT) == AT - timedelta(days=7)
    before = datetime.now(timezone.utc)
    got = parse_time("1h", "as_of")
    assert before - timedelta(hours=1) <= got <= datetime.now(timezone.utc) - timedelta(hours=1)
    assert got.tzinfo is not None


@pytest.mark.parametrize("text", REJECTED)
def test_other_forms_stay_invalid_and_name_the_relative_form(text):
    with pytest.raises(ValidationError) as exc:
        parse_time(text, "since", AT)
    assert exc.value.code == "invalid_argument"
    assert exc.value.field == "since"
    assert str(exc.value) == (
        f"invalid since: {text!r} is not an ISO 8601 date or time (e.g. 2024-01-02T03:04:05Z) or a relative time (e.g. 7d)"
    )


@pytest.mark.parametrize(("text", "reason"), NAMED.items())
def test_bad_times_name_what_is_wrong(text, reason):
    with pytest.raises(ValidationError) as exc:
        parse_time(text, "since", AT)
    assert (exc.value.field, str(exc.value).startswith(f"invalid since: {text!r} {reason}")) == ("since", True)


def test_a_date_a_year_or_a_month_reads_as_midnight_utc_at_its_start():
    assert parse_time(date(2021, 6, 1), "as_of") == datetime(2021, 6, 1, tzinfo=timezone.utc)
    assert parse_time("2021", "as_of") == datetime(2021, 1, 1, tzinfo=timezone.utc)
    assert parse_time("2021-06", "as_of") == datetime(2021, 6, 1, tzinfo=timezone.utc)
    g = ann_graph()
    rel = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=date(2021, 6, 1)))
    assert rel.event_time == datetime(2021, 6, 1, tzinfo=timezone.utc)
    knows = {
        "from_entity": "person:ann",
        "type": "KNOWS",
        "to_entity": "company:globex",
        "event_time": date(2021, 7, 1),
    }
    known = run(g.insert.facts({"relations": [knows]})).relations[0]
    assert known.event_time == datetime(2021, 7, 1, tzinfo=timezone.utc)
    as_ofs = ["2021", "2021-06", date(2021, 6, 1), "2021-07"]
    seen = {as_of: {r.id for r in run(g.retrieve("Ann", as_of=as_of)).subgraph.relations} for as_of in as_ofs}
    assert seen == {"2021": set(), "2021-06": {rel.id}, date(2021, 6, 1): {rel.id}, "2021-07": {rel.id, known.id}}


def test_a_count_before_year_one_is_out_of_range():
    for text in ("520000w", "9" * 5000 + "m"):
        with pytest.raises(ValidationError, match="^since is outside the representable datetime range$"):
            parse_time(text, "since", AT)
    assert parse_time("100000w", "since", AT).year == 109


def test_one_call_reads_since_and_until_against_one_now(monkeypatch):
    g = fresh_graph("relative")
    stepping_clock(monkeypatch)
    d = run(g.diff("7d", "1d"))
    assert (d.since, d.until) == (AT - timedelta(days=7), AT - timedelta(days=1))
    stepping_clock(monkeypatch)
    d = run(g.diff("1h"))
    assert (d.since, d.until) == (AT - timedelta(hours=1), AT)
    stepping_clock(monkeypatch)
    want = _ops.AsOf(AT - timedelta(days=1), AT - timedelta(days=2), scheduled=None)
    assert parse_as_of("1d", "2d") == want


def test_later_diff_pages_read_relative_bounds_from_the_cursor(monkeypatch):
    g = ann_graph()
    base = datetime.now(timezone.utc) + timedelta(minutes=10)
    ticks = (base + timedelta(minutes=n) for n in itertools.count())
    monkeypatch.setattr(client_module, "now", lambda: next(ticks))
    page = run(g.diff("1h", "1m", limit=1))
    first = page.next_cursor
    window = (page.since, page.until)
    assert window == (base - timedelta(hours=1), base - timedelta(minutes=1))
    ids = [e.id for e in page.entities_created]
    while page.next_cursor is not None:
        page = run(g.diff("1h", "1m", cursor=page.next_cursor, limit=1))
        assert (page.since, page.until) == window
        ids += [e.id for e in page.entities_created]
    assert sorted(ids) == ["company:acme", "company:globex", "person:ann"]
    with pytest.raises(ValidationError) as exc:
        run(g.diff(window[0] + timedelta(seconds=1), cursor=first, limit=1))
    assert exc.value.code == "invalid_cursor"


def test_event_time_and_as_of_take_relative_times_while_facts_items_stay_iso():
    g = ann_graph()
    before = instant()
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="3d"))
    after = instant()
    assert before - timedelta(days=3) <= acme.event_time <= after - timedelta(days=3)
    run(g.relations.create("person:ann", "KNOWS", "company:globex"))
    facts = {"relations": [{"from_entity": "person:ann", "type": "VISITED", "to_entity": "company:globex"}]}
    marked = instant()
    visited = run(g.insert.facts(facts, event_time="2w")).relations[0]
    assert marked - timedelta(weeks=2) <= visited.event_time <= instant() - timedelta(weeks=2)
    assert {r.id for r in run(g.retrieve("Ann", as_of="1d")).subgraph.relations} == {acme.id, visited.id}
    assert {r.id for r in run(g.neighbors("person:ann", as_of="1d")).relations} == {acme.id, visited.id}
    assert run(g.retrieve("Ann", known_at="1d")).subgraph.relations == []
    relation = {"from_entity": "person:ann", "type": "VISITED", "to_entity": "company:acme", "event_time": "7d"}
    with pytest.raises(ValidationError, match='invalid ISO 8601 string: "7d"'):
        run(g.insert.facts({"relations": [relation]}))
    schema = {"entities": [{"name": "Company", "properties": [{"name": "founded", "type": "datetime"}]}]}
    strict = fresh_graph("relative", schema=schema, schema_mode="strict")
    with pytest.raises(ValidationError):
        run(strict.entities.create("Initech", "Company", properties={"founded": "7d"}))
    assert _lenient_event_time("7d") is None


def test_cli_time_flags_take_relative_times_and_say_so(capsys):
    g = ann_graph()
    out = cli(g, ["diff", "--since", "7d", "--until", "1d", "--json"], capsys)
    assert from_iso(out["until"]) - from_iso(out["since"]) == timedelta(days=6)
    before = instant()
    rel = cli(g, ["relation", "create", "person:ann", "WORKS_AT", "company:acme", "--event-time", "3d"], capsys)
    assert from_iso(rel["event_time"]) >= before - timedelta(days=3)
    assert cli(g, ["retrieve", "Ann", "--as-of", "1d"], capsys)["subgraph"]["relations"][0]["id"] == rel["id"]
    assert main(["--store", "kuzu", "--uri", ":memory:", "diff", "--since", "7D"]) == 2
    err = capsys.readouterr().err
    assert err.startswith(f"error[invalid_argument]: invalid since: '7D' {REL}")
    assert "field: since" in err
    diff_help = build_parser()._subparsers._group_actions[0].choices["diff"].format_help()
    assert "relative such as 7d" in " ".join(diff_help.split())


def test_mcp_time_arguments_take_relative_times():
    with mcp_session(prefix="relative") as srv:
        run(srv.insert_facts({"entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}]}))
        d = run(srv.graph_diff("7d", "1d"))
        assert from_iso(d["until"]) - from_iso(d["since"]) == timedelta(days=6)
        rel = run(srv.create_relation("person:ann", "WORKS_AT", "company:acme", event_time="3d"))
        assert [
            r["id"] for r in run(srv.retrieve("Ann", as_of="1d", include_subgraph=True))["subgraph"]["relations"]
        ] == [rel["id"]]
        with pytest.raises(Exception, match="Entity 'person:ann' does not exist"):
            run(srv.neighbors("person:ann", known_at="1d"))
        with pytest.raises(ValidationError, match="^invalid as_of: '7D' is not a relative time, .* such as 7d$"):
            run(srv.retrieve("Ann", as_of="7D"))
