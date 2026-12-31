import json
import re
import time
from pathlib import Path

import pytest
from helpers import FakeLLM, extracting_llm, fresh_graph, json_file, kuzu_main, mcp_session, run, store_settings

from selfgraph import ValidationError
from selfgraph._redact import _FLAGS, PATTERNS, _live, _without_mentions, redactor
from selfgraph.runtime import build_graph, check_settings

SHARED = json.loads((Path(__file__).parent / "fixtures" / "redaction_cases.json").read_text(encoding="utf-8"))
KEY = "sk-proj-FAKEfakeFAKEfake0000notreal"
NOTE = f"Deploy notes.\nAnn set OPENAI_API_KEY={KEY} for the staging job.\n<private>Ann lives at 12 Elm Street.</private>\nAnn works at Acme."
HEXED = "dop_v1_{0} shpat_{1} dapi{1}".format("0123456789abcdef" * 4, "0123456789abcdef" * 2)
QUOTE = f"Ann uses token={KEY} at Acme"
FACTS = {
    "entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}],
    "relations": [
        {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme", "evidence": [{"quote": QUOTE}]}
    ],
}


def leaks(value) -> bool:
    text = json.dumps(value, default=str) if not isinstance(value, str) else value
    return "FAKEfake" in text or "Elm Street" in text


def stored(g) -> list:
    return [row.model_dump() for row in run(g.export_snapshot(allow_inconsistent=True))[1:-1]]


def test_the_shared_patterns_and_cases_match_the_fixture_both_sdks_read():
    assert [list(p) for p in PATTERNS] == SHARED["patterns"]
    for case in SHARED["cases"]:
        masked = redactor(case.get("extra", True)).mask(case["text"])
        assert [case["name"], *masked] == [case["name"], case["redacted"], case["secrets"], case["private"]]
        assert redactor(case.get("extra", True)).mask(case["redacted"]) == (case["redacted"], 0, 0)


def test_every_shared_pattern_has_a_case_that_its_hint_lets_through():
    texts = [case["text"] for case in SHARED["cases"]] + [HEXED]
    for place, (before, secret, _) in enumerate(PATTERNS):
        matched = [text for text in texts if re.search(f"{before}(?:{secret})", text, _FLAGS)]
        assert matched, f"add a case for {secret}"
        for text in matched:
            assert place in _live(text.lower()), secret


def test_skipping_patterns_by_hint_masks_the_same_as_scanning_for_all_of_them():
    every = re.compile("|".join(f"({before})({secret})" for before, secret, _ in PATTERNS), _FLAGS)

    def scan(text):
        counts = [0, 0]

        def replace(match):
            index = next(i for i in range(len(PATTERNS)) if match.group(2 * i + 2) is not None)
            counts[index == 0] += 1
            return match.group(2 * index + 1) + PATTERNS[index][2]

        return every.sub(replace, _without_mentions(text)).replace("\0", "<"), *counts

    texts = [case["text"] for case in SHARED["cases"]] + [HEXED]
    texts += [f"{a} {b}" for a, b in zip(texts, texts[1:] + texts[:1], strict=True)] + ["\n".join(texts)]
    for text in texts:
        for form in (text, text.upper(), text.lower(), text.swapcase(), f"\u0130\u212a {text}"):
            assert redactor(True).mask(form) == scan(form)


def test_hex_provider_tokens_are_masked():
    assert redactor(True).mask(HEXED) == ("[redacted] [redacted] [redacted]", 3, 0)


def test_a_secret_after_long_text_is_masked_in_linear_time():
    for part in (
        "key-a",
        "sk.eyJ",
        "dp.st.",
        "MTAx.",
        "&sig=%",
        "secret_",
        '"auth":"aaaa',
        '"auth"\n:\n"a',
        "?sig=a",
        "Authorization: Token a",
        "`<private>` ",
    ):
        for text in (part * (40_000 // len(part)), part + "a" * 40_000 + "!"):
            started = time.perf_counter()
            masked = redactor(True).mask(f"{text} GOCSPX-FAKEfakeFAKEfake0000")[0]
            assert time.perf_counter() - started < 5, part
            assert masked.endswith(" [redacted]"), part


def test_masking_twice_as_long_a_run_of_secret_starts_takes_about_twice_the_time():
    def cost(text):
        started = time.process_time()
        assert redactor(True).mask(f"{text} GOCSPX-FAKEfakeFAKEfake0000")[0].endswith(" [redacted]")
        return time.process_time() - started

    for part, end in (
        ("key:", ""),
        ("x_key=", ""),
        ("x_key=1", "("),
        ("eyJ-", ""),
        ("eyJ-", ".eyJ-"),
        ("sk-12345678901234567890key=abc123:", ""),
    ):
        short, long = (min(cost(part * (size // len(part)) + end) for _ in range(2)) for size in (20_000, 40_000))
        assert long < 3 * short + 0.05, part


def test_the_warning_says_how_much_of_the_text_private_blocks_hide():
    g = fresh_graph("redact-share")
    hidden = "x" * 73 + "🔒"
    for text, share in (
        (f"Ann works at Acme. <private>{hidden}", "1 private block, 81% of the text,"),
        (
            "Ann works at Acme. " + "Acme is big. " * 200 + "<private>a</private>",
            "1 private block, less than 1% of the text,",
        ),
        ("Ann <private>a</private> and <private>b</private>", "2 private blocks, 81% of the text,"),
    ):
        [warning] = [w for w in run(g.insert.text(text)).warnings if w.code == "redacted"]
        assert f"masked 0 secrets and {share} before the text was stored" in warning.message
    named = run(g.insert.text("Wrap an address in a `<private>` block. Ann works at Acme.", source_id="named"))
    assert not [w for w in named.warnings if w.code == "redacted"]
    assert "Ann works at Acme" in run(g.retrieve("where does Ann work, Acme")).context


def test_sync_masks_secrets_before_the_llm_the_store_and_history_see_them():
    llm = extracting_llm([("Person", "Ann"), ("Company", "Acme")], [("Ann", "WORKS_AT", "Acme")])
    g = fresh_graph("redact-sync", llm=llm)
    first = run(g.insert.sync({"deploy.md": NOTE}))
    redacted = [(w.code, w.source_id, w.message) for w in first.warnings if w.code == "redacted"]
    assert redacted == [
        (
            "redacted",
            "deploy.md",
            "masked 1 secret and 1 private block, 28% of the text, before the text was stored or sent to the LLM",
        )
    ]
    assert llm.calls and not any(leaks(user) for _, _, user in llm.calls)
    assert any("OPENAI_API_KEY=[redacted]" in user and "[private]" in user for _, _, user in llm.calls)
    assert not leaks(stored(g))
    again = run(g.insert.sync({"deploy.md": NOTE}))
    assert [(s.status, s.source_version) for s in again.sources] == [("unchanged", first.sources[0].source_version)]
    assert not leaks(run(g.retrieve("staging job OPENAI_API_KEY")).context)


def test_insert_text_masks_the_text_and_the_quotes_of_given_facts():
    g = fresh_graph("redact-text")
    text = f"{NOTE}\n{QUOTE}."
    result = run(g.insert.text(text, source_id="note", facts=FACTS))
    assert [w.message for w in result.warnings if w.code == "redacted"] == [
        "masked 3 secrets and 1 private block, 21% of the text, before the text was stored or sent to the LLM"
    ]
    assert not leaks(stored(g))
    [ev] = run(g.relations.evidence(result.relations[0].id)).items
    assert ev.quote == "Ann uses token=[redacted] at Acme"
    masked = redactor(True).mask(text)[0]
    assert masked[ev.start_offset : ev.end_offset] == ev.quote


def test_insert_facts_masks_evidence_quotes():
    g = fresh_graph("redact-facts")
    result = run(g.insert.facts(FACTS, source_id="doc"))
    assert [w.code for w in result.warnings] == ["redacted"]
    assert not leaks(stored(g))


def test_relation_create_and_update_mask_evidence_quotes_with_the_graph_setting():
    g = fresh_graph("redact-relations")
    run(g.insert.facts({"entities": FACTS["entities"]}))
    rel = run(g.relations.create("person:ann", "KNOWS", "company:acme", evidence=[{"source_id": "s", "quote": QUOTE}]))
    run(g.relations.update(rel.id, evidence=[{"source_id": "s", "quote": f"Bearer {KEY}"}]))
    run(
        g.relations.update_many(
            [{"id": rel.id, "evidence": [{"source_id": "s", "quote": f"<private>{KEY}</private>"}]}]
        )
    )
    quotes = sorted(ev.quote for ev in run(g.relations.evidence(rel.id)).items)
    assert quotes == ["Ann uses token=[redacted] at Acme", "Bearer [redacted]", "[private]"]
    assert not leaks(stored(g))
    g = fresh_graph("redact-relations-off", redact=False)
    run(g.insert.facts({"entities": FACTS["entities"]}))
    run(g.relations.create("person:ann", "KNOWS", "company:acme", evidence=[{"source_id": "s", "quote": QUOTE}]))
    assert leaks(stored(g))


def test_redact_false_or_extra_patterns_per_call_and_on_the_graph():
    g = fresh_graph("redact-off")
    kept = run(g.insert.text(NOTE, source_id="raw", redact=False))
    assert not [w for w in kept.warnings if w.code == "redacted"]
    assert leaks(stored(g))
    g = fresh_graph("redact-graph-off", redact=False)
    run(g.insert.facts(FACTS, source_id="doc"))
    assert leaks(stored(g))
    masked = run(g.insert.text("Ticket ACME-123456 is open.", source_id="t", redact=[r"\bACME-[0-9]{6}\b"]))
    assert [w.message for w in masked.warnings if w.code == "redacted"] == [
        "masked 1 secret and 0 private blocks before the text was stored or sent to the LLM"
    ]
    assert "ACME-123456" not in json.dumps(stored(g), default=str)
    g = fresh_graph("redact-graph-extra", redact=[r"\bACME-[0-9]{6}\b"])
    run(g.insert.sync({"t.md": f"Ticket ACME-654321 and {KEY}."}))
    assert "ACME-654321" not in json.dumps(stored(g), default=str) and not leaks(stored(g))


def test_extra_patterns_may_reuse_a_group_name():
    rules = redactor([r"(?P<v>ACME-\d+)", r"(?P<v>CORP-\d+)"])
    assert rules is not None
    assert rules.mask("ACME-1 and CORP-2") == ("[redacted] and [redacted]", 2, 0)


@pytest.mark.parametrize(
    ("value", "message"),
    [
        ("yes", "redact must be true, false, or a list of regular expressions, got string"),
        ([1], "redact must be true, false, or a list of regular expressions, got array"),
        (["("], "redact pattern '(' is not a valid regular expression"),
    ],
)
def test_a_bad_redact_option_fails_before_any_write(value, message):
    with pytest.raises(ValidationError) as caught:
        fresh_graph("redact-bad", redact=value)
    assert (str(caught.value), caught.value.field) == (message, "redact")
    g = fresh_graph("redact-bad-call")
    for call in (
        lambda: g.insert.text(NOTE, source_id="n", redact=value),
        lambda: g.insert.sync({"n": NOTE}, redact=value),
        lambda: g.insert.facts(FACTS, redact=value),
    ):
        with pytest.raises(ValidationError, match="redact"):
            run(call())
    assert stored(g) == []


def test_the_redact_setting_reads_words_and_json_lists():
    assert check_settings(store_settings(redact=None)).redact is True
    assert check_settings(store_settings(redact=" ")).redact is True
    assert check_settings(store_settings(redact="off")).redact is False
    assert check_settings(store_settings(redact='["x[0-9]+"]')).redact == ["x[0-9]+"]
    assert build_graph(store_settings(redact="false"))._redact is None
    for bad, message in (
        ("maybe", "redact must be true, false, or a JSON list of regular expressions, got 'maybe'"),
        ('["("]', "redact pattern '(' is not a valid regular expression"),
    ):
        with pytest.raises(ValidationError) as caught:
            check_settings(store_settings(redact=bad))
        assert (str(caught.value), caught.value.code, caught.value.field) == (message, "invalid_setting", "redact")


def test_cli_sync_and_insert_mask_by_default_and_take_redact(tmp_path, capsys):
    folder = tmp_path / "notes"
    folder.mkdir()
    (folder / "deploy.md").write_text(NOTE, encoding="utf-8")
    assert kuzu_main(tmp_path, "sync", str(folder)) == 0
    out = capsys.readouterr().out
    assert "redacted" in out and not leaks(out)
    assert kuzu_main(tmp_path, "insert", "facts", json_file(tmp_path, "f.json", FACTS), "--source-id", "doc") == 0
    assert kuzu_main(tmp_path, "export", "snapshot") == 0
    assert not leaks(capsys.readouterr().out)
    assert kuzu_main(tmp_path, "--redact", "false", "insert", "text", NOTE, "--source-id", "raw") == 0
    capsys.readouterr()
    assert kuzu_main(tmp_path, "export", "snapshot") == 0
    assert leaks(capsys.readouterr().out)


def test_mcp_tools_mask_with_the_server_setting(tmp_path, monkeypatch):
    (tmp_path / "notes").mkdir()
    (tmp_path / "notes" / "deploy.md").write_text(NOTE, encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    with mcp_session(prefix="mcp-redact") as server:
        text = run(server.insert_text(NOTE, source_id="note", full_result=True))
        facts = run(server.insert_facts(FACTS, source_id="doc", full_result=True))
        synced = run(server.sync_folder("notes"))
        for result in (text, facts, synced):
            assert "redacted" in [w["code"] for w in result["warnings"]]
        rel = run(
            server.create_relation("person:ann", "KNOWS", "company:acme", evidence=[{"source_id": "s", "quote": QUOTE}])
        )
        run(server.update_relation(rel["id"], evidence=[{"source_id": "s", "quote": f"Bearer {KEY}"}]))
        assert not leaks(stored(run(server._graph_handle())))
    with mcp_session(prefix="mcp-redact-off", redact="false") as server:
        run(server.insert_text(NOTE, source_id="note"))
        assert leaks(stored(run(server._graph_handle())))


def test_a_custom_llm_sees_masked_text_only():
    llm = FakeLLM()
    g = fresh_graph("redact-llm", llm=llm)
    run(g.insert.text(NOTE, source_id="note"))
    assert llm.calls and not any(leaks(system + user) for _, system, user in llm.calls)
