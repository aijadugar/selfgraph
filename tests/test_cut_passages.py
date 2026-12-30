import random

import pytest
from helpers import fresh_graph, run

from selfgraph import retrieval, terms

ROOM = "The team met in the large room and wrote down the plans for the next quarter. "
QUESTION = "how long does the billing service keep invoices"


class Reranker:
    def __init__(self):
        self.texts = []

    async def score(self, query, texts):
        self.texts.append(texts)
        return [-float(i) for i in range(len(texts))]


def graph_of(docs, **options):
    g = fresh_graph("cut", extraction="off", **options)
    for source, text in docs.items():
        run(g.insert.text(text, source_id=source, chunking="markdown" if source == "section" else "tokens"))
    return g


def regions(count):
    return {
        f"region-{i}": f"{ROOM * 12}The billing service in region {i} keeps invoices for {i + 2} years. {ROOM * 12}"
        for i in range(count)
    }


def test_later_passages_are_extracts_so_every_source_fits():
    docs = regions(12)
    found = run(graph_of(docs).retrieve(QUESTION, budget_tokens=3000)).context_records
    assert sorted(r.source_id for r in found) == sorted(docs)
    assert all(f"keeps invoices for {int(r.source_id[7:]) + 2} years." in r.text for r in found)
    assert found[0].text == docs[found[0].source_id].strip()
    cut = [r for r in found if len(r.text) < 600]
    assert len(cut) >= 9
    assert all(docs[r.source_id][r.start_offset : r.end_offset] == r.text for r in cut)


def test_the_offsets_of_an_extract_point_to_the_text_it_quotes():
    answer = "The billing service keeps invoices."
    docs = {
        **{f"first-{i}": f"{answer} Note {i}. " * 60 for i in range(3)},
        "emoji": f"\n\n {ROOM * 12}\U0001f680 {answer} \U0001f600 {ROOM * 12}",
        "cjk": f"{'会议室很大。' * 40}{answer} 计费服务保存发票三年。{'会议室很大。' * 40}",
        "title": f"# Dr. Fox? No. 7\n\n{ROOM * 12}{answer} {ROOM * 12}",
        "section": f"# Money\n\n{ROOM}\n\n## Bills\n\n{ROOM * 12}{answer} {ROOM * 12}",
        "bracket": f"[section: {ROOM * 12}{answer} {ROOM * 12}",
    }
    found = {r.source_id: r for r in run(graph_of(docs).retrieve(QUESTION, budget_tokens=3000)).context_records}
    leads = {"title": "[section: Dr. Fox? No. 7]\n", "section": "[section: Money > Bills]\n"}
    for source in ("emoji", "cjk", "title", "section", "bracket"):
        record, lead = found[source], leads.get(source, "")
        quote = docs[source][record.start_offset : record.end_offset]
        assert record.text == lead + quote
        assert answer in quote and len(quote) < len(docs[source]) / 2


def test_a_sentence_goes_on_after_a_soft_line_break():
    wrapped = f"The billing service keeps all of its invoices\nfor nine years, because {'the auditors, ' * 60}want them\n`by law`, in all of the countries it works in\n(so far)."
    config = "".join(f"\nbilling_service_{i}: invoices" for i in range(60))
    docs = {
        **{f"first-{i}": f"The billing service keeps invoices. Note {i}. " * 60 for i in range(3)},
        "wrapped": f"{ROOM * 6}\n{wrapped}\n\n{ROOM * 6}",
        "config": f"{ROOM * 6}\n{config}",
    }
    found = {r.source_id: r for r in run(graph_of(docs).retrieve(QUESTION, budget_tokens=3000)).context_records}
    assert wrapped in found["wrapped"].text
    assert found["config"].text.count("billing_service") < 20


def test_an_extract_holds_a_lone_character_of_the_query_inside_a_longer_run():
    docs = {
        **{f"first-{i}": f"猫 是 第 {i} 个。" * 60 for i in range(3)},
        "cat": f"{'会议室很大。' * 40}邻居家有一只小猫咪。{'会议室很大。' * 40}",
    }
    found = {r.source_id: r for r in run(graph_of(docs).retrieve("猫", budget_tokens=3000)).context_records}
    assert "小猫咪" in found["cat"].text and len(found["cat"].text) < 200


def test_an_extract_of_a_continued_table_points_past_the_repeated_header():
    rows = "".join(f"| option-{i} | Sets the value of number {i} for the team. |\n" for i in range(60))
    table = "| Name | Meaning |\n| --- | --- |\n" + rows
    g = graph_of({f"first-{i}": f"Read option-59 in the table. Note {i}. " * 60 for i in range(3)})
    run(g.insert.text(table, source_id="table", chunking="markdown", chunk_size=300, chunk_overlap=0))
    found = [r for r in run(g.retrieve("option-59", budget_tokens=3000)).context_records if r.source_id == "table"]
    last = next(r for r in found if "| option-59 |" in r.text)
    assert "| Name |" not in last.text
    assert table[last.start_offset : last.end_offset] == last.text


def test_the_filler_words_of_a_question_count_less():
    docs = {
        "filler": "I hear that they find rain.",
        **{f"lock-{i}": f"The lockfile of project {i} sits next to its settings." for i in range(2)},
        **{f"other-{i}": f"{ROOM}Item {i}." for i in range(12)},
    }
    g = graph_of(docs)
    question = "where do i find the lockfile"
    indexed = run(g.search(question, kinds=["passage"])).hits
    assert indexed[0].passage.source_id.startswith("lock-")
    g.store.passage_index = None
    assert run(g.search(question, kinds=["passage"])).hits == indexed


def test_two_linked_passages_come_for_each_plain_one():
    people = ["Ilse Brandt", "Omar Haddad", "Petra Novak", "Ravi Menon"]
    docs = {
        "film": f"The film Night Harbor was made by {', '.join(people)}.",
        **{name: f"{name} grew up near the coast." for name in people},
        **{f"film-{i}": f"A film about topic {i} was shown. {ROOM}" for i in range(20)},
    }
    found = run(graph_of(docs).retrieve("who made the film Night Harbor", budget_tokens=3000)).context_records
    assert sorted(r.source_id for r in found[3:7]) == people


def test_a_reranker_scores_whole_passages_and_up_to_forty_of_them():
    reranker, docs = Reranker(), regions(45)
    found = run(graph_of(docs, reranker=reranker).retrieve(QUESTION, budget_tokens=5000)).context_records
    assert [len(texts) for texts in reranker.texts] == [40]
    assert set(reranker.texts[0]) <= {text.strip() for text in docs.values()}
    assert len(found) > 20
    assert [r.score for r in found] == [-float(i) for i in range(len(found))]


COUNT = retrieval.context_tokens
PIECES = [
    "invoice",
    "Invoices",
    "analyses",
    "company",
    "people",
    "mice",
    "Zürich",
    "日本語",
    "検索",
    "\U0001f680",
    "it's",
]
FILLER = ["the", "team", "met", "plans", "3.14", "| a |", "# x", "`code`"]
ENDS = [
    " ",
    " ",
    " ",
    " ",
    " ",
    " ",
    ". ",
    ".\n",
    "\n",
    "? ",
    "; ",
    "。",
    "\nand so on, over the soft end of the line ",
]


def plain_cut(chunk, weights):
    body, spans, start = chunk["text"].strip(), [], 0
    for end in [*(m.end() for m in retrieval._SENTENCE_BREAK.finditer(body)), len(body)]:
        if body[start:end].strip():
            stems = retrieval._stems(retrieval._tokens(retrieval._code_words(body[start:end])))
            spans.append((start, end, COUNT(body[start:end]), stems & weights.keys()))
        start = end
    best, run = -1.0, ""
    for i in range(len(spans)):
        j, used, held = i, 0, set()
        while j < len(spans) and (j == i or used + spans[j][2] <= retrieval._CUT_TOKENS):
            used, held, j = used + spans[j][2], held | spans[j][3], j + 1
        score = round(sum(weights[t] for t in sorted(held)), 9)
        if score > best:
            best, run = score, body[spans[i][0] : spans[j - 1][1]]
    return run.strip()


@pytest.mark.parametrize("seed", range(6))
def test_an_extract_is_the_one_a_look_at_every_sentence_finds(seed, monkeypatch):
    counted = []

    monkeypatch.setattr(retrieval, "context_tokens", lambda text: counted.append(text) or COUNT(text))
    pick, cut, every = random.Random(seed), 0, 0
    for _ in range(120):
        words = [*pick.choices(PIECES, k=pick.randint(0, 3)), *FILLER]
        text = "x" + "".join(pick.choice(words) + pick.choice(ENDS) for _ in range(pick.choice([60, 150, 400])))
        asked = pick.sample(PIECES, 4)
        weights = {
            t: pick.choice([0.25, 1.0, 1.0, pick.random()])
            for t in retrieval._stems(retrieval._tokens(" ".join(asked)))
        }
        found = retrieval._cut_passage({"text": text}, weights)
        if found is not None:
            cut += 1
            every += len(retrieval._SENTENCE_BREAK.findall(text))
            assert found[0] == plain_cut({"text": text}, weights)
            assert text[found[1] : found[2]] == found[0]
    assert cut > 60
    assert len(counted) < every * 0.9


def test_only_the_sentences_near_a_query_word_are_counted(monkeypatch):
    counted = []

    monkeypatch.setattr(retrieval, "context_tokens", lambda text: counted.append(text) or COUNT(text))
    text = f"{ROOM * 40}The billing service keeps invoices. {ROOM * 40}"
    quote, *_ = retrieval._cut_passage({"text": text}, {"invoice": 1.0})
    assert "keeps invoices" in quote
    assert len(counted) < 20


def test_every_word_with_a_stem_holds_one_of_the_stem_parts():
    words = {
        *terms._SINGULARS,
        *terms._IRREGULAR,
        *terms._KEEP_S,
        *terms._NOT_US,
        "analyses",
        "viruses",
        "class",
        "bus",
        "is",
        "y",
        "s",
    }
    words |= {
        w + end
        for w in [*words, *terms._SINGULARS.values(), *terms._IRREGULAR.values(), "company", "box", "batch", "quiz"]
        for end in ("s", "es")
    }
    words |= {w[:-1] + "ies" for w in words if w.endswith("y")} | {w[:-2] + "es" for w in words if w.endswith("is")}
    assert not [w for w in words if not any(part in w for part in terms.stem_parts(terms.stem(w)))]
