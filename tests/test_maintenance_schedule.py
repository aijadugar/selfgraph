import asyncio
import contextlib

import pytest
from helpers import fresh_graph, run

import selfgraph.mcp.server as srv
from selfgraph import ValidationError
from selfgraph.cli import _maintenance_loop, build_parser
from selfgraph.runtime import GraphSettings


def _flaky(g, monkeypatch):
    prune, calls = g.maintenance.prune, []

    async def flaky(**options):
        calls.append(options)
        if len(calls) == 1:
            raise RuntimeError("store hiccup")
        return await prune(**options)

    monkeypatch.setattr(g.maintenance, "prune", flaky)
    return calls


def test_maintenance_run_logs_a_failed_run_and_keeps_going(caplog, monkeypatch):
    g = fresh_graph("mt-run")
    run(g.entities.create("Lonely", "Person"))
    calls = _flaky(g, monkeypatch)
    args = build_parser().parse_args(["maintenance", "run", "--every", "6h"])
    assert args.every == 21600
    args.every = 0.01
    lines = _maintenance_loop(g, args)
    assert run(asyncio.wait_for(anext(lines), 10)) == "prune dry_run=true entities=1 relations=0 retired_versions=0"
    run(lines.aclose())
    assert "maintenance failed: RuntimeError: store hiccup" in caplog.messages
    assert (calls[1]["orphaned"], calls[1]["retired_before"], calls[1]["dry_run"]) == (True, "30d", True)


def test_maintenance_run_applies_the_given_criteria_only():
    g = fresh_graph("mt-run-apply")
    run(g.entities.create("Lonely", "Person"))
    args = build_parser().parse_args(["maintenance", "run", "--every", "1m", "--orphaned", "--apply"])
    args.every = 0.01
    lines = _maintenance_loop(g, args)
    first, second = (run(asyncio.wait_for(anext(lines), 10)) for _ in range(2))
    run(lines.aclose())
    assert (first, second) == (
        "prune dry_run=false entities=1 relations=0 retired_versions=0",
        "prune dry_run=false entities=0 relations=0 retired_versions=0",
    )
    retired = build_parser().parse_args(["maintenance", "run", "--every", "1d", "--retired-before", "7d"])
    assert (retired.orphaned, retired.retired_before) == (False, "7d")


def test_maintenance_run_past_max_delete_logs_a_failure_and_deletes_nothing(caplog):
    g = fresh_graph("mt-run-limit")
    run(g.entities.create("Lonely", "Person"))
    argv = ["maintenance", "run", "--every", "1m", "--orphaned", "--max-delete", "0", "--apply"]
    args = build_parser().parse_args(argv)
    args.every = 0.01
    lines = _maintenance_loop(g, args)

    async def first_failure():
        step = asyncio.ensure_future(anext(lines))
        while not caplog.messages:
            await asyncio.sleep(0.01)
        step.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await step

    run(asyncio.wait_for(first_failure(), 10))
    assert caplog.messages[0].startswith("maintenance failed: ValidationError: prune would delete 1 entities")
    assert len(run(g.entities.list()).items) == 1


@pytest.mark.parametrize("value", ["0m", "3w", "6", "1s"])
def test_maintenance_run_refuses_a_bad_interval(value):
    with pytest.raises(ValidationError) as bad:
        build_parser().parse_args(["maintenance", "run", "--every", value])
    assert (bad.value.code, bad.value.field, str(bad.value).splitlines()[0]) == (
        "invalid_argument",
        "every",
        f"invalid every: {value!r} is not an interval from 1m to 2w such as 30m, 6h, or 1d",
    )


def test_server_schedule_reads_flags_then_environment(monkeypatch):
    monkeypatch.delenv("SELFGRAPH_MAINTENANCE_EVERY", raising=False)
    monkeypatch.delenv("SELFGRAPH_MAINTENANCE_PRUNE", raising=False)
    settings = GraphSettings()
    assert srv._schedule(settings, None, '{"orphaned": true}') is None
    assert srv._schedule(settings, "1h", None) == (3600, {"orphaned": True, "retired_before": "30d"})
    monkeypatch.setenv("SELFGRAPH_MAINTENANCE_EVERY", "2d")
    monkeypatch.setenv("SELFGRAPH_MAINTENANCE_PRUNE", '{"older_than": "90d", "dry_run": false}')
    assert srv._schedule(settings, None, None) == (172800, {"older_than": "90d", "dry_run": False})
    for prune, field, message in (
        ("[]", "maintenance_prune", "maintenance_prune must be a JSON object"),
        (
            '{"dry_run": false}',
            "maintenance_prune",
            "a read-only server cannot apply maintenance; drop dry_run false from maintenance_prune",
        ),
        ('{"orphan": true}', "orphan", "unknown option 'orphan' for maintenance_prune; did you mean 'orphaned'?"),
    ):
        with pytest.raises(ValidationError) as bad:
            srv._schedule(GraphSettings(read_only=True), "1h", prune)
        assert (bad.value.field, str(bad.value).splitlines()[0].partition(" (valid")[0]) == (field, message)
    for prune, message in (
        ('{"min_relevance": 5}', "min_relevance must be"),
        ('{"older_than": "2s"}', "invalid older_than: '2s'"),
        ('{"orphaned": true, "max_delete": -1}', "max_delete must be >= 0, got -1"),
    ):
        with pytest.raises(ValidationError, match=message):
            srv._schedule(settings, "1h", prune)
    with pytest.raises(ValidationError, match="invalid maintenance_every: '0m'"):
        srv._schedule(settings, "0m", None)
    monkeypatch.setenv("SELFGRAPH_MAINTENANCE_PRUNE", '{"orphan": true}')
    with pytest.raises(ValidationError, match=r" \(from SELFGRAPH_MAINTENANCE_PRUNE\)$"):
        srv._schedule(settings, None, None)
    monkeypatch.setenv("SELFGRAPH_MAINTENANCE_EVERY", "0m")
    with pytest.raises(ValidationError, match=r" \(from SELFGRAPH_MAINTENANCE_EVERY\)$"):
        srv._schedule(settings, None, None)


def test_server_maintenance_survives_a_failed_run_and_stops_on_shutdown(capsys, monkeypatch):
    g = fresh_graph("mt-serve")
    calls = _flaky(g, monkeypatch)

    async def handle():
        return g

    async def serve():
        while len(calls) < 3:
            await asyncio.sleep(0.01)

    monkeypatch.setattr(srv, "_graph_handle", handle)

    async def scenario():
        await srv._maintained(serve, (0.01, {"orphaned": True}))
        stopped = len(calls)
        await asyncio.sleep(0.05)
        return stopped

    assert run(scenario()) == len(calls) == 3
    err = capsys.readouterr().err.splitlines()
    assert err[:2] == [
        "selfgraph mcp: maintenance failed: RuntimeError: store hiccup",
        "selfgraph mcp: prune dry_run=true entities=0 relations=0 retired_versions=0",
    ]


def test_cli_mcp_forwards_the_maintenance_flags(monkeypatch):
    from selfgraph.cli import main

    seen = []
    monkeypatch.setattr(srv, "run_stdio", lambda settings, **schedule: seen.append(schedule))
    flags = ["--maintenance-every", "1h", "--maintenance-prune", '{"orphaned": true}']
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp", *flags]) == 0
    assert seen == [{"maintenance_every": "1h", "maintenance_prune": '{"orphaned": true}'}]


def test_server_diagnostics_reach_the_selfgraph_mcp_logger_and_stderr_once(caplog, capsys):
    before = (list(srv._log.handlers), srv._log.level)
    with caplog.at_level("INFO"), srv._diagnostics():
        srv._log.info("prune dry_run=true")
    assert capsys.readouterr().err == "selfgraph mcp: prune dry_run=true\n"
    assert [(r.name, r.getMessage()) for r in caplog.records] == [("selfgraph.mcp", "prune dry_run=true")]
    assert (srv._log.handlers, srv._log.level) == before


def test_a_notice_is_dropped_when_the_process_has_no_stderr(monkeypatch, capsys):
    from selfgraph._human import write_stderr

    monkeypatch.setattr("sys.stderr", None)
    write_stderr("note: hidden")
    assert capsys.readouterr().out == ""
