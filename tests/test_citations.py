import asyncio
import json
import time

import pytest
from helpers import cli, fresh_graph, mcp_session, run, unique_ns

from selfgraph import SelfGraph, ValidationError, check_citations

FACTS = {
    "entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}],
    "relations": [
        {"from_entity": "person:ann", "type": "CEO_OF", "to_entity": "company:acme", "properties": {"since": 2019}}
    ],
}


def _graph():
    g = fresh_graph("cite")
    run(g.insert.facts(FACTS))
    run(g.insert.text("Acme hired 40 engineers.", source_id="note"))
    return g


def test_numbered_retrieve_numbers_every_record_and_lists_evidence():
    g = _graph()
    plain = run(g.retrieve("Ann Acme engineers"))
    assert plain.evidence is None and "evidence" not in plain.model_dump()
    result = run(g.retrieve("Ann Acme engineers", numbered=True))
    lines = result.context.split("\n")
    assert lines[0] == "SOURCE #1 | Acme hired 40 engineers."
    assert [r.n for r in result.evidence] == list(range(1, len(lines) + 1))
    assert [line.split(" | ", 1)[1] for line in lines] == [r.text for r in result.evidence]
    first = result.evidence[0]
    assert first.kind == "passage" and first.id.startswith("sv:") and ":chunk:" in first.id
    kinds = {r.kind: r.id for r in result.evidence}
    assert kinds["entity"] in {"person:ann", "company:acme"} and kinds["relation"].startswith("relation:")
    assert plain.context == "\n".join(line.replace(f" #{i + 1} |", " |") for i, line in enumerate(lines))
    later = run(g.retrieve("Acme engineers", numbered=7))
    assert later.evidence[0].n == 7 and later.context.startswith("SOURCE #7 | ")
    assert run(g.retrieve("Ann", numbered=True, budget_tokens=1)).evidence == []
    for bad, message in ((0, "numbered must be >= 1, got 0"), ("1", "numbered must be an integer, got string")):
        with pytest.raises(ValidationError, match=message):
            run(g.retrieve("Ann", numbered=bad))


def test_check_citations_reports_unknown_uncited_and_unsupported():
    g = _graph()
    result = run(g.retrieve("Ann Acme engineers", numbered=True))
    ceo = next(r.n for r in result.evidence if "CEO_OF" in r.text)
    answer = f"Ann is CEO of Acme [{ceo}]. Acme hired 40 engineers.[1]\nIt is in Berlin [1, 9]! Bob runs it [1]. Yes.\nCarol owns Globex [99]."
    report = run(g.check_citations(answer, result))
    assert report.model_dump() == {
        "ok": False,
        "unknown": [9, 99],
        "uncited": ["Yes."],
        "unsupported": [
            {"sentence": "It is in Berlin [1, 9]!", "cited": [1, 9], "missing": ["Berlin"], "closest": None},
            {"sentence": "Bob runs it [1].", "cited": [1], "missing": ["Bob", "runs"], "closest": None},
        ],
    }
    good = f"Ann is CEO of Acme since 2019 [{ceo}].\n\nAcme has 40 engineers [1]."
    assert check_citations(good, result).ok
    assert check_citations(good, json.loads(result.model_dump_json())).ok
    assert check_citations(good, result.evidence).ok
    no_numbers = "evidence holds no numbered records; check against the result of a numbered retrieve"
    for unnumbered in (run(g.retrieve("Ann")), {"foo": 1}, {"evidence": None}, []):
        with pytest.raises(ValidationError, match=no_numbers) as err:
            check_citations(good, unnumbered)
        assert err.value.field == "evidence"
    with pytest.raises(ValidationError, match="evidence must be a retrieve result") as err:
        check_citations(good, [{"n": "1", "text": "x"}])
    assert err.value.field == "evidence"
    with pytest.raises(ValidationError, match="answer must be a string, got null"):
        check_citations(None, [])


def test_cli_retrieve_numbered_and_check_citations(capsys, tmp_path):
    g = _graph()
    printed = cli(g, ["retrieve", "Ann", "Acme", "--numbered"], capsys)
    evidence = tmp_path / "evidence.json"
    evidence.write_text(json.dumps(printed))
    answer = tmp_path / "answer.txt"
    answer.write_text("Acme hired 40 engineers [1]. Globex did too [1].")
    report = cli(None, ["check-citations", str(answer), "--evidence", str(evidence)], capsys)
    assert report["unsupported"] == [
        {"sentence": "Globex did too [1].", "cited": [1], "missing": ["Globex"], "closest": None}
    ]


def test_mcp_numbering_continues_across_retrieves_and_resets_on_namespace_switch():
    with mcp_session(prefix="cite") as srv:
        run(srv.insert_facts(FACTS))
        first = run(srv.retrieve("Ann", numbered=True))["evidence"]
        second = run(srv.retrieve("Acme", numbered=True))["evidence"]
        assert "evidence" not in run(srv.retrieve("Acme"))
        assert [r["n"] for r in first + second] == list(range(1, len(first) + len(second) + 1))
        last = next(r["n"] for r in second if "CEO_OF" in r["text"])
        report = run(srv.check_citations(f"Ann is CEO of Acme [{last}]. Ann leads Acme [{last}]."))
        assert report["unsupported"] == [
            {"sentence": f"Ann leads Acme [{last}].", "cited": [last], "missing": ["leads"], "closest": last}
        ]
        run(srv.use_namespace(unique_ns("cite-other")))
        with pytest.raises(ValidationError, match="no numbered retrieve in this session") as caught:
            run(srv.check_citations(f"Ann leads Acme [{last}]."))
        assert caught.value.field is None


def test_concurrent_mcp_retrieves_in_one_session_never_share_a_number():
    with mcp_session(prefix="cite") as srv:
        run(srv.insert_facts(FACTS))

        async def both():
            return await asyncio.gather(srv.retrieve("Ann", numbered=True), srv.retrieve("Acme", numbered=True))

        first, second = (r["evidence"] for r in run(both()))
        assert sorted(r["n"] for r in first + second) == list(range(1, len(first) + len(second) + 1))
        cited = [next(r["n"] for r in held if "CEO_OF" in r["text"]) for held in (first, second)]
        report = run(srv.check_citations(f"Ann is CEO of Acme [{cited[0]}]. Ann runs Acme [{cited[1]}]."))
        assert (report["unknown"], [u["missing"] for u in report["unsupported"]]) == ([], [["runs"]])


def test_mcp_retrieves_overtaken_by_a_namespace_switch_leave_no_evidence(monkeypatch):
    with mcp_session(prefix="cite") as srv:
        run(srv.insert_facts(FACTS))
        first = run(srv.list_namespaces())["active"]
        retrieve = SelfGraph.retrieve

        async def overtaken():
            started, release = asyncio.Event(), asyncio.Event()

            async def slow(graph, *args, **kwargs):
                started.set()
                await release.wait()
                return await retrieve(graph, *args, **kwargs)

            monkeypatch.setattr(SelfGraph, "retrieve", slow)
            calls = asyncio.gather(srv.retrieve("Ann", numbered=True), srv.retrieve("Acme", numbered=True))
            await started.wait()
            await srv.use_namespace(unique_ns("cite-other"))
            await srv.use_namespace(first)
            release.set()
            return await calls

        assert all(result["evidence"] for result in run(overtaken()))
        with pytest.raises(ValidationError, match="no numbered retrieve in this session"):
            run(srv.check_citations("Ann is CEO of Acme [1]."))
        fresh = run(srv.retrieve("Ann", numbered=True))["evidence"]
        assert fresh[0]["n"] == 1
        cited = next(r["n"] for r in fresh if "CEO_OF" in r["text"])
        assert run(srv.check_citations(f"Ann is CEO of Acme [{cited}]."))["ok"] is True


def test_mcp_keeps_one_copy_of_a_repeated_evidence_record_under_every_number():
    with mcp_session(prefix="cite") as srv:
        note = "Acme hired 40 engineers."
        run(srv.insert_facts(FACTS))
        run(srv.insert_text(note, source_id="note", metadata={"desk": "news"}))
        issued = []

        async def ask():
            for result in await asyncio.gather(*(srv.retrieve(q, numbered=True) for q in ("Ann Acme", "Acme", "Ann"))):
                issued.extend(result["evidence"])

        run(ask())
        run(ask())
        run(srv.update_entity("person:ann", properties={"role": "director"}))
        run(srv.forget_source("note", "erase"))
        run(srv.insert_text(note, source_id="memo"))
        run(ask())

        issued.sort(key=lambda r: r["n"])
        assert [r["n"] for r in issued] == list(range(1, len(issued) + 1))
        keys = [(r["kind"], r["id"], r["text"]) for r in issued]
        held = srv._state.evidence
        assert len({id(record) for record in held}) == len(set(keys)) < len(keys)
        assert list(held) == keys
        assert len({key[1] for key in keys if key[0] == "passage" and key[2] == note}) == 2

        leads = [r["n"] for r in issued if "CEO_OF" in r["text"]]
        assert len(leads) > 3
        assert run(srv.check_citations(" ".join(f"Ann is CEO of Acme [{n}]." for n in leads)))["ok"] is True
        ann = [r["n"] for r in issued if r["id"] == "person:ann"]
        report = run(srv.check_citations(f"Ann is director [{ann[0]}]. Ann is director [{ann[-1]}]."))
        assert [(u["cited"], u["missing"]) for u in report["unsupported"]] == [([ann[0]], ["director"])]
        assert run(srv.check_citations(f"Ann [{len(issued) + 1}]."))["unknown"] == [len(issued) + 1]

        run(srv.use_namespace(unique_ns("cite-other")))
        assert (list(held), held.kept) == ([], {})


def test_check_citations_passes_a_refusal_and_reads_ranges_footnotes_and_lenticular_brackets():
    evidence = [
        {"n": 1, "kind": "relation", "id": "r1", "text": "Ann -[WORKS_AT]-> Acme"},
        {"n": 2, "kind": "relation", "id": "r2", "text": "Bob -[WORKS_AT]-> Acme"},
        {"n": 3, "kind": "passage", "id": "p3", "text": "Bob lives in Berlin."},
    ]
    for answer, uncited, unsupported in (
        ("I don't know.", [], []),
        ("The graph does not say.", [], []),
        ("I cannot answer. Nothing is known. None of the sources say.", [], []),
        ("Ann never answered.", ["Ann never answered."], []),
        ("Ann does not work at Acme.", ["Ann does not work at Acme."], []),
        ("Ann and Bob work at Acme [1-2]. Ann works at Acme [^1]. Bob works at Acme 【2】。", [], []),
        ("It ran in [2021-2022].", ["It ran in [2021-2022]."], []),
        ("Bob lives in Paris [1, 3].", [], [([1, 3], ["Paris"], 3)]),
        ("Ann lives in Rome [1–3].", [], [([1, 2, 3], ["Rome"], 1)]),
        ("Carol is in Rome [1].", [], [([1], ["Carol", "Rome"], None)]),
    ):
        report = check_citations(answer, evidence)
        got = [(u.cited, u.missing, u.closest) for u in report.unsupported]
        assert (report.ok, report.uncited, got) == (not uncited and not unsupported, uncited, unsupported), answer
    assert check_citations("Ann works at Acme [1-900].", evidence).unknown == [900]
    assert check_citations(f"Ann works at Acme [{2**70}].", evidence).unknown == [2**70]


def test_check_citations_rejects_two_evidence_records_with_one_number_in_either_order():
    good = {"n": 1, "kind": "passage", "id": "p1", "text": "The fee is 25 dollars."}
    other = {"n": 1, "kind": "passage", "id": "p2", "text": "Unrelated text about reporting."}
    for evidence in ([good, other], [other, good], {"evidence": [good, {**good, "n": 2}, other]}):
        with pytest.raises(ValidationError) as caught:
            check_citations("The fee is 25 dollars [1].", evidence)
        assert (str(caught.value), caught.value.field) == (
            "evidence has more than one record numbered 1; give each record its own number, as a numbered retrieve does",
            "evidence",
        )


def test_check_citations_reads_a_whole_float_number_as_that_integer():
    record = {"kind": "passage", "id": "p1", "text": "The fee is 25 dollars."}
    for n in (1.0, 1e0):
        assert check_citations("The fee is 25 dollars [1].", [{**record, "n": n}]).ok
    with pytest.raises(ValidationError) as caught:
        check_citations("The fee is 25 dollars [1].", [{**record, "n": 1}, {**record, "n": 1.0}])
    assert str(caught.value) == (
        "evidence has more than one record numbered 1; give each record its own number, as a numbered retrieve does"
    )
    for bad in (1.5, float("nan"), float("inf"), "1", True):
        with pytest.raises(ValidationError) as caught:
            check_citations("The fee is 25 dollars [1].", [{**record, "n": bad}])
        assert str(caught.value).startswith("evidence must be a retrieve result")


def test_check_citations_exits_1_when_not_ok_and_an_empty_answer_is_not_ok(capsys, tmp_path):
    from selfgraph.cli import main

    evidence = {"evidence": [{"n": 1, "text": "Ann Lee is the CEO of Acme."}]}
    assert [check_citations(text, evidence).ok for text in ("", " \n ", "[1]")] == [False, False, False]
    path, answer = tmp_path / "evidence.json", tmp_path / "answer.txt"
    path.write_text(json.dumps(evidence))
    for text, code in (("Ann Lee is the CEO of Acme [1].", 0), ("Ann Lee is the CEO of Globex [1].", 1), ("", 1)):
        answer.write_text(text)
        assert main(["check-citations", str(answer), "--evidence", str(path)]) == code
        assert json.loads(capsys.readouterr().out)["ok"] is (code == 0)


def test_check_citations_checks_lowercase_words_and_one_entity_record_per_claim():
    evidence = [
        {"n": 1, "kind": "entity", "id": "person:priya-raman", "text": "Priya Raman (Person)"},
        {"n": 2, "kind": "entity", "id": "team:platform-team", "text": "Platform Team (Team)"},
        {"n": 3, "kind": "relation", "id": "r1", "text": "Priya Raman WORKS_AT Acme. Acme stores orders in Postgres."},
    ]
    answers = {
        "Priya Raman leads the Platform Team [1, 2].": ["leads", "Platform", "Team"],
        "Priya Raman is in the Platform Team [1, 2].": ["Platform", "Team"],
        "Priya Raman owns a robot named zed [1].": ["owns", "robot", "named", "zed"],
        "Acme stores orders in mysql [3].": ["mysql"],
        "Acme stores orders in MySQL [3].": ["MySQL"],
    }
    for answer, missing in answers.items():
        report = check_citations(answer, evidence)
        assert not report.ok and [u.missing for u in report.unsupported] == [missing]
    for answer in ("Priya Raman works at Acme [3].", "Priya Raman is a person [1].", "Acme stores orders [1, 3]."):
        assert check_citations(answer, evidence).ok


def test_check_citations_supports_with_the_best_entity_record_in_any_order_and_keeps_clitics_whole():
    team = {"n": 1, "kind": "entity", "id": "team:platform-team", "text": "Platform Team (Team)"}
    head = {
        "n": 2,
        "kind": "entity",
        "id": "person:priya-raman",
        "text": "Priya Raman (Person) {role=head of Platform Team}",
    }
    for evidence in ([team, head], [{**head, "n": 1}, {**team, "n": 2}]):
        assert check_citations("Priya Raman is head of Platform Team [1, 2].", evidence).ok
        report = check_citations("Priya Raman leads Platform Team [1, 2].", evidence)
        assert [u.missing for u in report.unsupported] == [["leads"]]
    relation = [{"n": 1, "kind": "relation", "id": "r1", "text": "Ann -[CEO_OF]-> Acme"}]
    assert check_citations("Ann is Acme's CEO [1].", relation).ok
    assert check_citations("ANN IS ACME'S CEO [1].", relation).ok
    for answer in (
        "Ann doesn't run Acme [1].",
        "Ann can't run Acme [1].",
        "Ann won’t run Acme [1].",
        "Can't Ann run Acme [1].",
    ):
        assert [u.missing for u in check_citations(answer, relation).unsupported] == [["run"]]


def test_check_citations_keeps_abbreviations_inside_cited_sentences():
    evidence = [
        {
            "n": 1,
            "kind": "passage",
            "id": "p1",
            "text": "Duke Energy Corp. and NextEra Energy, Inc. and Chevron Corp. operate U.S. utilities. No. 1",
        },
        {"n": 2, "kind": "passage", "id": "p2", "text": "European grid assets expanded."},
    ]
    for answer in (
        "Duke Energy Corp. operates utilities [1].",
        "Duke Energy Corp. operates No. 1 [1].",
        "NextEra Energy, Inc. and Chevron Corp. operate U.S. utilities [1].",
        "NextEra Energy, Inc. operates in the U.S. [1] European grid assets expanded [2].",
    ):
        assert check_citations(answer, evidence).ok
    ev = [
        {"n": 1, "kind": "passage", "id": "p1", "text": "Ann acquired Globex."},
        {"n": 2, "kind": "passage", "id": "p2", "text": "She leads sales."},
    ]
    for answer, first in (
        ("Bob said no. Ann acquired Globex [1].", "Bob said no."),
        ("Acme Corp. She leads sales [2].", "Acme Corp."),
        ("Bob said no. she leads sales [2].", "Bob said no."),
    ):
        report = check_citations(answer, ev)
        assert (report.uncited, report.unsupported) == ([first], [])
    split = check_citations("U.S. utilities operate. European grid assets expanded [2].", evidence)
    assert (split.uncited, split.unsupported) == (["U.S. utilities operate."], [])
    split_q = check_citations("Did it operate in the U.S.? European grid assets expanded [2].", evidence)
    assert (split_q.ok, split_q.uncited, split_q.unsupported) == (False, ["Did it operate in the U.S.?"], [])
    uncited = check_citations("Duke Energy Corp. operates in the U.S.", evidence)
    assert (uncited.ok, uncited.uncited) == (False, ["Duke Energy Corp. operates in the U.S."])


def test_check_citations_ignores_romance_and_german_function_words_and_elisions():
    """A French answer that restates its record passes; elided articles and function words are not terms."""
    evidence = [
        {
            "n": 1,
            "kind": "passage",
            "id": "p1",
            "text": "Le plafond est fixé à 32 600 € et la majoration à 100 € par enfant.",
        }
    ]
    assert check_citations("Le plafond de la majoration est de 100 € par enfant [1].", evidence).ok
    report = check_citations("Le plafond du quotient familial s'élève à 32 600 € [1].", evidence)
    assert [u.missing for u in report.unsupported] == [["quotient", "familial", "élève"]]
    english = [{"n": 1, "kind": "passage", "id": "p1", "text": "Cells need oxygen."}]
    assert [u.missing for u in check_citations("Cells die without oxygen [1].", english).unsupported] == [
        ["die", "without"]
    ]
    assert [u.missing for u in check_citations("Cells need l'2 oxygen [1].", english).unsupported] == [["l", "2"]]
    two = [{"n": 1, "kind": "passage", "id": "p1", "text": "Cells need 2 oxygen."}]
    assert [u.missing for u in check_citations("Cells need l'_2 oxygen [1].", two).unsupported] == [["l"]]
    modifier = [{"n": 1, "kind": "passage", "id": "p1", "text": "L\u02bcenfant dort."}]
    assert check_citations("L\u02bcenfant dort [1].", modifier).ok


def test_check_citations_skips_function_words_but_not_acronyms_and_names():
    for answer, text, missing in (
        (
            "Le plafond est fixé à 32 600 € par enfant pour les familles [1].",
            "Plafond fixé 32 600 € enfant.",
            ["familles"],
        ),
        ("Für einen Antrag mit einem Formular [1].", "Antrag Formular", []),
        ("Les familles ont un plafond [1].", "Familles plafond", []),
        ("À Paris, une famille per ora [1].", "Paris famille ora", []),
        ("The UN sanctioned Iran [1].", "The EU sanctioned Iran.", ["UN"]),
        ("UN sanctioned Iran [1].", "The EU sanctioned Iran.", ["UN"]),
        ("Ed met Al about Y, OS and NAS [1].", "Met.", ["Ed", "Al", "Y", "OS", "NAS"]),
    ):
        report = check_citations(answer, [{"n": 1, "kind": "passage", "id": "p1", "text": text}])
        assert [w for u in report.unsupported for w in u.missing] == missing


@pytest.mark.parametrize("hidden", ["\u00ad", "\u2060"], ids=["soft hyphen", "word joiner"])
def test_a_word_split_by_an_invisible_format_character_is_still_found_and_cited(hidden):
    text = f"The sur{hidden}charge on high in{hidden}comes is due."
    g = fresh_graph("cite_format")
    run(g.insert.text(text, source_id="doc", facts={"entities": [], "relations": []}))
    assert len(run(g.search("surcharge incomes")).hits) == 1
    passage = [{"n": 1, "kind": "passage", "id": "p", "text": text}]
    assert check_citations("The surcharge on high incomes is due [1].", passage).ok
    plain = [{"n": 1, "kind": "passage", "id": "p", "text": text.replace(hidden, "")}]
    assert check_citations(f"{text[:-1]} [1].", plain).ok
    bought = "บริษัทแอคมี\u200bซื้อ\u200bบริษัทโกลเบ็กซ์"
    thai = [{"n": 1, "kind": "passage", "id": "p", "text": f"{bought}\u200bในปี 2021"}]
    assert check_citations(f"{bought} [1].", thai).ok


def test_check_citations_keeps_a_number_with_a_decimal_or_group_separator_whole():
    text = "Acme's revenue rose 3.5% to $1.2 billion in 2021, with 1,250 employees. Profit fell -0.4% to 12,000,000."
    evidence = [{"n": 1, "kind": "passage", "id": "p1", "text": text}]
    good = (
        "Acme's revenue rose 3.5% to $1.2 billion in 2021 [1].",
        "Acme had 1,250 employees [1].",
        "Profit fell -0.4% to 12,000,000 [1].",
        "Acme's revenue rose 3.5. [1]",
        "Acme's revenue rose 3.5.[1] Acme had 1,250 employees [1].",
    )
    for answer in good:
        assert check_citations(answer, evidence).ok, answer
    wrong = {
        "Acme's revenue rose 5.3% to $2.1 billion in 2021 [1].": ["5.3", "2.1"],
        "Acme had 250,1 employees in 2021 [1].": ["250,1"],
        "Acme had 1,205 employees [1].": ["1,205"],
        "Acme's revenue rose 35% in 2021 [1].": ["35"],
        "Acme's revenue rose 3 [1].": ["3"],
        "Profit fell -4.0% [1].": ["4.0"],
        "Profit fell 12,000,00 [1].": ["12,000,00"],
        "Acme's revenue rose 5.3. [1]": ["5.3"],
    }
    for answer, missing in wrong.items():
        report = check_citations(answer, evidence)
        assert not report.ok and [u.missing for u in report.unsupported] == [missing], answer
    glued = [{"n": 1, "kind": "passage", "id": "p2", "text": "收入增长3.5%，v3.5"}]
    assert check_citations("收入增长3.5%[1]", glued).ok
    assert [u.missing for u in check_citations("收入增长5.3%[1]", glued).unsupported] == [["5.3"]]
    assert [u.missing for u in check_citations("v5.3 [1]", glued).unsupported] == [["v5", "3"]]


def test_check_citations_checks_the_sign_currency_and_percent_mark_of_a_number():
    text = "The temperature was 5C. The price was €1.2M. The rate was 5. The loss was $2.1M."
    evidence = [{"n": 1, "kind": "passage", "id": "p1", "text": text}]
    assert check_citations("The temperature was 5C, the price was €1.2M, the rate was 5 [1].", evidence).ok
    wrong = {
        "The temperature was -5C [1].": ["-5"],
        "The price was $1.2M [1].": ["$1.2"],
        "The rate was 5% [1].": ["5%"],
        "The loss was -$2.1M [1].": ["-$2.1"],
        "The loss was −$2.1M [1].": ["−$2.1"],
        "The rate was ¥5 [1].": ["¥5"],
    }
    for answer, missing in wrong.items():
        assert [u.missing for u in check_citations(answer, evidence).unsupported] == [missing], answer
    cases = {
        ("Growth was 5 percent [1].", "Growth was 5%."): True,
        ("Growth was 5% [1].", "Growth was 5 percent."): True,
        ("Sales were USD 2.1M [1].", "Sales were $2.1M."): True,
        ("Sales were €2.1M [1].", "Sales were EUR 2.1M."): True,
        ("Sales were 2.1 EUR [1].", "Sales were €2.1."): True,
        ("Sales were £2.1M [1].", "Sales were GBP 2.1M."): True,
        ("Sales were 2.1M [1].", "Sales were $2.1M."): True,
        ("Acme charges $ 25 [1].", "Acme charges € 25."): False,
        ("Acme charges $ 25 [1].", "Acme charges €25."): False,
        ("Acme charges $25 [1].", "Acme charges $ 25."): True,
        ("Acme charges USD 25 [1].", "Acme charges $ 25."): True,
        ("Acme charges 25 [1].", "Acme charges € 25."): True,
        ("Acme charges ¥ 25 [1].", "Acme charges £ 25."): False,
        ("Acme charges £ 25 [1].", "Acme charges GBP 25."): True,
        ("It was 5C [1].", "It was -5C."): False,
        ("It was -5C [1].", "It was −5C."): True,
        ("It ranged 5-7C on 2021-03-05 [1].", "It ranged 5-7C on 2021-03-05."): True,
        ("COVID-19 cases rose [1].", "COVID-19 cases rose."): True,
        ("The loss of $2.1M was booked [1].", "The -$2.1M was booked."): False,
    }
    for (answer, record), ok in cases.items():
        assert check_citations(answer, [{"n": 1, "kind": "passage", "id": "p1", "text": record}]).ok is ok, answer


def test_check_citations_splits_a_long_run_of_sentence_stops_in_linear_time():
    evidence = [{"n": 1, "kind": "passage", "id": "p1", "text": "Acme hired 40 engineers."}]
    for stop in ".!?":
        start = time.perf_counter()
        report = check_citations(stop * 20_000 + "Z", evidence)
        assert time.perf_counter() - start < 2 and not report.ok
    for unit in ("Dr. a ", "U.S. a "):
        start = time.perf_counter()
        report = check_citations(unit * 4_000, evidence)
        assert time.perf_counter() - start < 2 and not report.ok
    assert check_citations("Acme hired 40 engineers... [1] Acme hired 40 engineers?! [1]", evidence).ok


def test_check_citations_ignores_discourse_markers_and_plain_prepositions():
    evidence = [
        {"n": 1, "kind": "passage", "id": "p1", "text": "The rule requires a firm to keep records for six years."}
    ]
    for answer in (
        "Under the rule, a firm must keep records for six years [1].",
        "A firm must keep records for six years under the rule [1].",
        "However, a firm must keep records for six years [1].",
        "Therefore a firm must keep records within six years [1].",
        "Moreover, upon the rule a firm thus keeps records because of six years [1].",
    ):
        assert check_citations(answer, evidence).ok
    report = check_citations("However, a bank must keep files for six years [1].", evidence)
    assert [u.missing for u in report.unsupported] == [["bank", "files"]]
    for answer, text, missing in (
        ("Recruit owns Indeed [1].", "Recruit owns Glassdoor.", ["Indeed"]),
        ("Ann rides Via [1].", "Ann rides Uber.", ["Via"]),
        ("HOWEVER, Ann rides Uber [1].", "Ann rides Uber.", ["HOWEVER"]),
        ("Indeed, Ann rides Uber [1].", "Ann rides Uber.", []),
    ):
        report = check_citations(answer, [{"n": 1, "kind": "passage", "id": "p1", "text": text}])
        assert [w for u in report.unsupported for w in u.missing] == missing


def test_check_citations_splits_after_closing_punctuation():
    evidence = [{"n": 1, "kind": "passage", "id": "p1", "text": "Ann acquired Globex Corp. next."}]
    for first in (
        'Bob said "No."',
        "Bob asked “Why?”",
        "Bob refused (for now!)",
        "Bob said 'No.'",
        "Bob said ‘No.’",
        "Bob said «No.»",
        "He runs (Acme Corp.)",
    ):
        report = check_citations(f"{first} Ann acquired Globex [1].", evidence)
        assert (report.uncited, report.unsupported) == ([first], [])

    report = check_citations("Ann (“Globex Corp.” next) acquired Globex [1].", evidence)
    assert report.ok


def test_check_citations_keeps_a_superscript_or_a_fraction_apart_from_the_digits_before_it():
    for claim, source, missing in (
        ("10²", "10²", []),
        ("10²", "102", ["10", "²", "10²"]),
        ("102", "10²", ["102"]),
        ("1½", "1½", []),
        ("1½", "1 1/2", []),
        ("1½", "11/2", ["1", "½", "1½"]),
        ("11/2", "1½", ["11", "11/2"]),
        ("2024", "2024¹", []),
        ("10₋₃", "10₋₃", []),
        ("10₋₃", "10-3", ["10₋₃", "₋₃"]),
        ("10-3", "10₋₃", ["10-3"]),
        ("１０²", "10²", []),
        ("10²", "10 in 2 regions", ["10²"]),
        ("10²", "2 and 10", ["10²"]),
        ("1½", "1 site, 1/2 staff", ["1½"]),
        ("10²", "10 2", ["10²"]),
        ("10²", "10₂", ["10²"]),
        ("10⁽²⁾", "10⁽²⁾", []),
        ("10⁽", "10", ["10⁽"]),
        ("10⁺²", "10⁺²", []),
        ("１．５²", "1.5²", []),
        ("１．５²", "1.5 or 5²", ["１．５²"]),
        ("1﹒5²", "1.5 or 5²", ["1﹒5²"]),
        ("10²", "10²⁰", ["²", "10²"]),
    ):
        evidence = [{"n": 1, "kind": "passage", "id": "p1", "text": f"Growth was {source}."}]
        report = check_citations(f"Growth was {claim} [1].", evidence)
        assert (claim, source, [w for u in report.unsupported for w in u.missing]) == (claim, source, missing)


def test_check_citations_compares_full_width_numbers_in_their_plain_form_and_reports_them_as_written():
    for claim, source, missing in (
        ("２５％", "２５％", []),
        ("25%", "２５％", []),
        ("２５％", "25%", []),
        ("25％", "25", ["25％"]),
        ("－25", "25", ["－25"]),
        ("２５％", "３５％", ["２５"]),
        ("２．５％", "２．５％", []),
        ("１，０００", "1,000", []),
        ("１，０００", "１，００１", ["１，０００"]),
        ("２０２４－０１－０２", "２０２４－０１－０２", []),
        ("１０：３０", "10:31", ["３０", "１０：３０"]),
        ("＄５", "$5", []),
        ("＄５", "¥5", ["＄５"]),
        ("𝟐𝟓％", "𝟐𝟓％", []),
    ):
        evidence = [{"n": 1, "kind": "passage", "id": "p1", "text": f"Growth was {source}."}]
        report = check_citations(f"Growth was {claim} [1].", evidence)
        found = [w for u in report.unsupported for w in u.missing]
        assert (claim, source, report.ok, found) == (claim, source, not missing, missing)
