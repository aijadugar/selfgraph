import json
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

import pytest
from helpers import fresh_graph, json_file, kuzu_main, mcp_session, run

from selfgraph import ValidationError, ids, retrieval

SIGNATURE = {"signature": "def chargeCard(card)", "path": "billing/cards.py"}
CODE = [
    {"id": "function:billing.chargecard", "type": "Function", "name": "chargeCard", "properties": SIGNATURE},
    {"id": "function:billing.charge_card", "type": "Function", "name": "charge_card"},
    {"id": "file:billing", "type": "File", "name": "billing/cards.py"},
]


class Reranker:
    async def score(self, query, texts):
        return [len(t) for t in texts]


def code_graph(**kwargs):
    g = fresh_graph("search", **kwargs)
    run(g.insert.facts({"entities": CODE}))
    for source in ("note", "copy"):
        run(g.insert.text("Ann charges every card on Monday.", source_id=source))
    return g


def hits(result):
    return [(h.kind, h.id, h.matched) for h in result.hits]


def test_cli_and_mcp_search_print_the_hits(tmp_path, capsys):
    assert kuzu_main(tmp_path, "insert", "facts", json_file(tmp_path, "code.json", {"entities": CODE})) == 0
    capsys.readouterr()
    assert kuzu_main(tmp_path, "search", "charge", "card", "--kind", "entity", "--type", "Function", "--k", "1") == 0
    assert [(h["id"], h["passage"]) for h in json.loads(capsys.readouterr().out)["hits"]] == [
        ("function:billing.charge_card", None)
    ]
    with mcp_session("search") as srv:
        run(srv.insert_facts({"entities": CODE}))
        out = run(srv.search("chargeCard", kinds=["entity"], k=1))
    assert [h["id"] for h in out["hits"]] == ["function:billing.chargecard"]


def test_search_folds_accents_and_finds_cjk_words():
    g = fresh_graph("search")
    none = {"entities": [], "relations": []}
    run(g.insert.text("José works at Café Münster in Zürich.", source_id="fr", facts=none))
    run(g.insert.text("安妮在阿克米公司工作。他们生产火箭。", source_id="zh", facts=none))
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Bob Café"}]}))
    for query in ("cafe", "Café", "CAFE"):
        assert [(h.kind, h.matched) for h in run(g.search(query)).hits] == [("entity", ["cafe"]), ("passage", ["cafe"])]
    for query in ("jose", "zurich", "火箭", "安妮"):
        assert [h.kind for h in run(g.search(query)).hits] == ["passage"]
    run(g.insert.facts({"entities": [{"type": "Drink", "name": "Thé"}]}))
    assert [h.id for h in run(g.search("thé")).hits] == ["drink:thé"]
    run(g.insert.text("Мой дом.", source_id="ru", facts=none))
    assert [h.kind for h in run(g.search("мой")).hits] == ["passage"]
    assert run(g.search("мои")).hits == []


def test_search_and_retrieve_find_a_one_character_cjk_query():
    g = fresh_graph("search")
    run(g.insert.text("猫が好きです。", source_id="note", facts={"entities": [{"type": "Person", "name": "Taro"}]}))
    assert [(h.kind, h.matched) for h in run(g.search("猫")).hits] == [("passage", ["猫"])]
    assert "猫が好きです。" in run(g.retrieve("猫")).context


def test_a_one_character_query_counts_every_use_alike():
    for query, texts in (
        ("猫", ["猫 猫咪", "猫咪 猫咪"]),
        ("カ", ["カタカナ", "ｶﾀｶﾅ"]),
        ("人", ["人。人工のもの", "人。大工のもの"]),
    ):
        g = fresh_graph("search-lone")
        for i, text in enumerate(texts):
            run(g.insert.text(text, source_id=f"s{i}", facts={"entities": [], "relations": []}))
        scores = [h.score for h in run(g.search(query, kinds=("passage",))).hits]
        assert len(scores) == 2 and scores[0] == scores[1] > 0, query


UNSPACED = [
    ("สมชายทำงานที่ธนาคารกรุงเทพ", "ธนาคาร"),
    ("ສົມພອນເຮັດວຽກຢູ່ທະນາຄານ", "ທະນາຄານ"),
    ("សុខដារាធ្វើការនៅធនាគារ", "ធនាគារ"),
    ("အောင်ကျော်သည်ဘဏ်တွင်အလုပ်လုပ်သည်", "ဘဏ်"),
]


def test_search_finds_words_inside_unspaced_thai_lao_khmer_and_burmese_text():
    g = fresh_graph("search")
    for i, (text, _) in enumerate(UNSPACED):
        run(g.insert.text(text, source_id=f"u{i}", facts={"entities": [], "relations": []}))
    assert [[h.passage.text for h in run(g.search(word)).hits] for _, word in UNSPACED] == [[t] for t, _ in UNSPACED]


def test_check_answerable_splits_unspaced_questions_at_names_and_question_words():
    g = fresh_graph("search")
    names = ["张伟", "田中太郎", "สมชาย"]
    run(g.insert.facts({"entities": [{"type": "Person", "name": n} for n in names]}))
    questions = ["张伟在哪里工作？", "田中太郎はどこで働いていますか？", "สมชายทำงานที่ไหน"]
    reports = [run(g.check_answerable(q)) for q in questions]
    assert [(r.verdict, [(t.term, t.status) for t in r.terms]) for r in reports] == [
        ("partial", [("张伟", "entity"), ("工作", "missing")]),
        ("partial", [("田中太郎", "entity"), ("働", "missing")]),
        ("partial", [("สมชาย", "entity"), (unicodedata.normalize("NFKC", "ทำงาน"), "missing")]),
    ]


def test_check_answerable_keeps_question_words_inside_words_and_covers_lone_characters():
    g = fresh_graph("search")
    passages = ["ผ้าฝ้ายราคาสองร้อยบาท", "张伟住在北京", "田中太郎は東京の会社で働いています"]
    for i, text in enumerate(passages):
        run(g.insert.text(text, source_id=f"p{i}", facts={"entities": [], "relations": []}))
    run(g.insert.facts({"entities": [{"type": "Person", "name": n} for n in ["张伟", "田中太郎", "အောင်ကျော်"]]}))
    questions = [
        "ผ้าไหมราคาเท่าไหร่",
        "อาคารไหม้เมื่อไหร่",
        "အောင်ကျော်ဘာသာဘာသင်သလဲ",
        "张伟教几何吗",
        "张伟住哪里？",
        "田中太郎はどこで働いていますか？",
    ]
    reports = [run(g.check_answerable(q)) for q in questions]
    assert [(r.verdict, [(t.term, t.status) for t in r.terms]) for r in reports] == [
        ("not_answerable", [("ผ้าไหมราคา", "missing")]),
        ("not_answerable", [("อาคารไหม้", "missing")]),
        ("partial", [("အောင်ကျော်", "entity"), ("ဘာသာဘာသင်", "missing")]),
        ("partial", [("张伟", "entity"), ("教几何", "missing")]),
        ("answerable", [("张伟", "entity"), ("住", "passage")]),
        ("answerable", [("田中太郎", "entity"), ("働", "passage")]),
    ]


def test_check_answerable_needs_lone_kanji_and_korean_syllables_to_stand_alone():
    g = fresh_graph("search")
    passages = [
        "田中太郎は銀行で働いています",
        "田中太郎の祖父は医者です",
        "田中太郎は住所を変えた",
        "민수는 집중을 좋아해요",
    ]
    for i, text in enumerate([*passages, "ひろしは学生です"]):
        run(g.insert.text(text, source_id=f"p{i}", facts={"entities": [], "relations": []}))
    run(g.insert.facts({"entities": [{"type": "Person", "name": n} for n in ["田中太郎", "민수", "ひろし"]]}))
    questions = [
        "田中太郎はどこへ行きましたか？",
        "田中太郎の父は誰ですか？",
        "田中太郎はどこに住んでいますか？",
        "민수 집 좋아해요?",
        "ひろしはどこ？",
    ]
    reports = [run(g.check_answerable(q)) for q in questions]
    assert [(r.verdict, [(t.term, t.status) for t in r.terms]) for r in reports] == [
        ("partial", [("田中太郎", "entity"), ("行", "missing")]),
        ("partial", [("田中太郎", "entity"), ("父", "missing")]),
        ("partial", [("田中太郎", "entity"), ("住", "missing")]),
        ("partial", [("민수", "entity"), ("집", "missing"), ("좋아해요", "passage")]),
        ("answerable", [("ひろし", "entity")]),
    ]
    run(g.insert.text("田中太郎は北京に行きました", source_id="p5", facts={"entities": [], "relations": []}))
    report = run(g.check_answerable(questions[0]))
    assert (report.verdict, [(t.term, t.status) for t in report.terms]) == (
        "answerable",
        [("田中太郎", "entity"), ("行", "passage")],
    )


def test_search_ranks_entities_and_passages_with_code_aware_words():
    g = code_graph()
    found = run(g.search("charge card", types=["function", "File"]))
    assert found.tiers == {"seeds": "bm25", "rerank": "off"}
    entities = [("entity", "function:billing.charge_card", ["card", "charge"])]
    entities += [("entity", "function:billing.chargecard", ["card", "charge"]), ("entity", "file:billing", ["card"])]
    assert [h for h in hits(found) if h[0] == "entity"] == entities
    [passage] = [h for h in found.hits if h.kind == "passage"]
    assert (passage.entity, found.hits[0].passage, passage.matched) == (None, None, ["card", "charge"])
    assert passage.passage.text == "Ann charges every card on Monday."
    versions = {s: ids.source_version_id(s, ids.content_hash(passage.passage.text.encode())) for s in ("note", "copy")}
    assert (
        passage.id
        == min(ids.chunk_id(sv, 0) for sv in versions.values())
        == f"{passage.passage.source_version}:chunk:0"
    )
    assert versions[passage.passage.source_id] == passage.passage.source_version
    assert [h.score for h in found.hits] == sorted((h.score for h in found.hits), reverse=True)
    assert hits(run(g.search("chargeCard", kinds=["entity"])))[:2] == [
        ("entity", "function:billing.chargecard", ["card", "charge", "chargecard"]),
        ("entity", "function:billing.charge_card", ["card", "charge"]),
    ]
    assert hits(run(g.search("cards.py", types=["function"], k=1))) == [
        ("entity", "function:billing.chargecard", ["cards", "py"])
    ]
    assert [h.kind for h in run(g.search("charge card", kinds=["passage"])).hits] == ["passage"]


def test_search_breaks_bm25_ties_by_id_before_applying_k():
    g = fresh_graph("search")
    for eid in ("place:b", "place:a"):
        run(g.entities.create("North depot", "Place", id=eid))
    run(g.entities.create("Container", "Thing", id="thing:c"))
    run(g.relations.create("place:b", "HOLDS", "thing:c"))
    run(g.maintenance.decay(dry_run=False))

    first, both = (run(g.search("North depot", k=k, kinds=["entity"], seeds="bm25", rerank="off")).hits for k in (1, 2))
    assert [h.id for h in both] == ["place:a", "place:b"]
    assert both[0].score == both[1].score
    assert both[0].entity.relevance < both[1].entity.relevance
    assert first == both[:1]


def test_search_types_include_schema_subtypes():
    schema = {"entities": [{"name": "Person"}, {"name": "Manager", "parent": "Person"}, {"name": "Place"}]}
    g = fresh_graph("search", schema=schema)
    run(g.insert.facts({"entities": [{"type": t, "name": f"Ann {t}"} for t in ("Person", "Manager", "Place")]}))
    for types, expected in (
        (["person"], ["manager:ann-manager", "person:ann-person"]),
        (["Manager"], ["manager:ann-manager"]),
    ):
        assert sorted(h.id for h in run(g.search("ann", types=types)).hits) == expected


def test_search_reranks_the_hits_on_one_scale():
    g = code_graph(reranker=Reranker())
    custom = run(g.search("charge card"))
    assert (custom.tiers["rerank"], custom.hits[0].id) == ("custom", "function:billing.chargecard")
    off, lexical = (run(g.search("Monday charges", rerank=tier)) for tier in ("off", "lexical"))
    assert lexical.tiers == {"seeds": "bm25", "rerank": "lexical"}
    assert sorted(h.id for h in lexical.hits) == sorted(h.id for h in off.hits)
    assert [h.score for h in lexical.hits] == sorted((h.score for h in lexical.hits), reverse=True)
    assert {h.id: h.score for h in lexical.hits} != {h.id: h.score for h in off.hits}


def test_explain_splits_each_score_into_its_parts(tmp_path, capsys):
    g = code_graph()
    run(g.insert.text("Ann pays with the charge card on Monday.", source_id="long"))
    found = run(g.search("charge card", explain=True)).hits
    assert {h.kind for h in found} == {"entity", "passage"}
    for h in found:
        p = h.parts
        assert (p.embedding, p.rerank) == (None, None)
        assert round(p.words + p.substring + p.phrase, 6) == round(h.score, 6)
    assert any(h.parts.substring for h in found if h.kind == "entity")
    assert any(h.parts.phrase for h in found if h.kind == "passage")
    seeds = run(g.retrieve("charge card", explain=True)).seeds
    assert [s.parts for s in seeds] == [h.parts for h in found if h.kind == "entity"][: len(seeds)]
    ranked = run(g.search("charge card", rerank="lexical", explain=True)).hits
    assert all(h.parts.rerank == h.score for h in ranked)
    assert "parts" not in run(g.search("charge card")).model_dump()["hits"][0]
    assert "parts" not in run(g.retrieve("charge card")).model_dump()["seeds"][0]

    assert kuzu_main(tmp_path, "insert", "facts", json_file(tmp_path, "code.json", {"entities": CODE})) == 0
    capsys.readouterr()
    assert kuzu_main(tmp_path, "search", "charge", "card", "--explain") == 0
    assert all("words" in h["parts"] for h in json.loads(capsys.readouterr().out)["hits"])
    assert kuzu_main(tmp_path, "retrieve", "charge", "card", "--explain") == 0
    assert all("words" in s["parts"] for s in json.loads(capsys.readouterr().out)["seeds"])
    with mcp_session("search") as srv:
        run(srv.insert_facts({"entities": CODE}))
        hits = run(srv.search("charge card", explain=True))["hits"]
        seeds = run(srv.retrieve("charge card", explain=True))["seeds"]
        plain = run(srv.retrieve("charge card"))["seeds"]
    assert all("words" in h["parts"] for h in hits)
    assert [set(s) for s in seeds] == [{"id", "score", "matched", "parts"}] * len(seeds)
    assert [set(s) for s in plain] == [{"id", "score", "matched"}] * len(plain)


def test_search_reads_the_graph_as_of_a_time_and_skips_replaced_passages():
    g = fresh_graph("search")
    run(g.insert.text("Ann paints murals.", source_id="note"))
    before = datetime.now(timezone.utc)
    run(g.insert.text("Ann paints portraits.", source_id="note", replace_source=True))
    run(g.insert.facts({"entities": [{"type": "Style", "name": "Mural Painting"}]}))
    assert [h.passage.text for h in run(g.search("paints", kinds=["passage"])).hits] == ["Ann paints portraits."]
    then = run(g.search("murals", known_at=before))
    assert [h.passage.text for h in then.hits if h.passage] == ["Ann paints murals."]
    assert "style:mural-painting" not in [h.id for h in then.hits]
    assert "style:mural-painting" in [h.id for h in run(g.search("murals")).hits]


def test_search_keeps_only_the_passages_and_entities_of_the_given_sources():
    facts = {"entities": [{"type": "City", "name": "Lisbon"}]}
    with mcp_session("search") as srv:
        g = run(srv._graph_handle())
        run(g.insert.text("Ann moved to Lisbon.", source_id="turn-1", facts=facts))
        run(g.insert.text("Lisbon trams are yellow.", source_id="turn-2", facts={"entities": []}))
        hits = run(g.search("Lisbon", source_ids=["turn-2"])).hits
        assert [(h.kind, h.passage.source_id if h.passage else h.id) for h in hits] == [("passage", "turn-2")]
        hits = run(g.search("Lisbon", source_ids=["turn-1"])).hits
        assert sorted(h.passage.source_id if h.passage else h.id for h in hits) == ["city:lisbon", "turn-1"]
        out = run(srv.search("Lisbon", source_ids=["turn-2"]))
        assert [h["passage"]["source_id"] for h in out["hits"]] == ["turn-2"]
    with pytest.raises(ValidationError, match="source_ids must name at least one source id"):
        run(fresh_graph("search").search("a", source_ids=[]))


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"query": " "}, "query cannot be empty"),
        ({"query": "a", "kinds": []}, "kinds must name at least one kind"),
        ({"query": "a", "kinds": ["edge"]}, "kinds must be entity or passage, got 'edge'"),
        ({"query": "a", "types": []}, "types must name at least one type"),
        ({"query": "a", "k": 0}, "k must be >= 1, got 0"),
        ({"query": "a", "explain": 1}, "explain must be a boolean, got number"),
    ],
)
def test_search_validates_its_arguments(kwargs, message):
    with pytest.raises(ValidationError, match=message):
        run(fresh_graph("search").search(**kwargs))


def test_possessive_query_ranks_the_name_above_a_contraction_fragment():
    g = fresh_graph("search")
    run(g.insert.text("Ann owns the ledger.", source_id="owner"))
    run(g.insert.text("S S S S.", source_id="noise"))
    found = run(g.search("Ann's", kinds=["passage"]))
    assert [h.passage.text for h in found.hits] == ["Ann owns the ledger."]
    assert found.hits[0].matched == ["ann"]
    run(g.insert.text("Ca owns the backup.", source_id="negative-noise"))
    assert run(g.search("can’t", kinds=["passage"])).hits == []
    run(g.insert.facts({"entities": [{"type": "Letter", "name": "S"}]}))
    assert "letter:s" not in [h.id for h in run(g.search("Ann’s", kinds=["entity"])).hits]


def test_digit_and_acronym_code_parts_rank_the_specific_passage_first():
    g = fresh_graph("search")
    for source, text in [("generic", "parser parser."), ("specific", "HTTP2Parser handles requests.")]:
        run(g.insert.text(text, source_id=source))
    found = run(g.search("http parser", kinds=["passage"]))
    assert found.hits[0].passage.source_id == "specific"
    assert found.hits[0].matched == ["http", "parser"]


def test_duplicate_source_copies_do_not_change_passage_scores_or_order():
    g = fresh_graph("search")
    run(g.insert.text("quartz routing", source_id="routing"))
    run(g.insert.text("quartz", source_id="mineral"))
    before = run(g.search("quartz routing", kinds=["passage"]))
    for i in range(4):
        run(g.insert.text("quartz routing", source_id=f"copy-{i}"))
    after = run(g.search("quartz routing", kinds=["passage"]))
    assert [(h.passage.text, h.score) for h in after.hits] == [(h.passage.text, h.score) for h in before.hits]


def _agent_graph():
    """Load the agent benchmark schema and facts into a fresh superseding graph.

    @return (SelfGraph): the graph seeded with the agent benchmark fixture.
    """
    data = Path(__file__).resolve().parents[1] / "benchmarks" / "agent" / "data"
    g = fresh_graph("search", schema=json.loads((data / "schema.json").read_text()), contradiction="supersede")
    run(g.insert.facts(json.loads((data / "facts.json").read_text())))
    return g


def test_tuned_defaults_rank_the_causing_incident_above_generic_systems():
    """The retuned lexical constants keep the causing incident ahead of every generic system.

    One lexical constant pair cannot both hold inc-131 in the top two here and keep the Dockside dependency
    chain in q19 at budget 110: the two objectives sit on opposite sides of the length-normalization
    boundary. The constants favor q19 coverage, so inc-131 trades down while inc-114 still leads every
    system. See test_tuned_defaults_keep_the_q19_dependency_chain_at_budget.
    """
    found = run(_agent_graph().search("List every incident and the system that caused it.", kinds=["entity"], k=8))
    systems = [h.score for h in found.hits if h.id.startswith("system:")]
    assert found.hits[0].id == "incident:inc-114"
    assert all(found.hits[0].score > s for s in systems)


def test_tuned_defaults_keep_the_q19_dependency_chain_at_budget():
    """Budget 110 retains Dockside -[DEPENDS_ON]-> Atlas Gateway so the chain from Dockside to Keyring holds."""
    res = run(
        _agent_graph().retrieve(
            "If Keyring is unavailable, which systems are affected, directly or indirectly?",
            numbered=True,
            budget_tokens=110,
        )
    )
    assert "Dockside -[DEPENDS_ON]-> Atlas Gateway" in res.context


def test_corpus_statistics_count_each_section_identity():
    """Passages that share body text under different headings count as distinct corpus documents.

    Document frequency is keyed by the scored identity, section and text together. Two bodies that are
    identical under different headings therefore contribute two documents, where two true duplicates
    contribute one, so the matched passage's score differs between the two arrangements.
    """
    same = "# Keyring\n## Export pipeline\nnightly invoice job runs."
    other = "# Atlas\n## Export pipeline\nnightly invoice job runs."
    query = "keyring atlas export pipeline invoice"

    def score(docs):
        g = fresh_graph("search")
        for body, source in docs:
            run(g.insert.text(body, source_id=source, chunking="markdown"))
        return [h.score for h in run(g.search(query, kinds=["passage"])).hits]

    assert score([(same, "a"), (same, "b")]) != score([(same, "a"), (other, "b")])


LONG_NOTE = "Ann keeps the API docs in the wiki. The key for the vault is with Bob. Linear holds the tickets. " * 5
PHRASE_NOTE = "The Linear API key is in the vault."


def _phrase_graph():
    g = fresh_graph("search")
    for i in range(8):
        run(g.insert.text(f"Note {i}. {LONG_NOTE}", source_id=f"long-{i}"))
    run(g.insert.text(PHRASE_NOTE, source_id="phrase"))
    return g


def test_a_passage_with_the_query_words_together_ranks_above_long_passages_with_them_apart():
    g = _phrase_graph()
    found = run(g.search("linear api key", kinds=["passage"])).hits
    assert found[0].passage.source_id == "phrase"
    assert found[0].score > found[1].score
    assert run(g.search("api docs wiki", kinds=["passage"])).hits[0].passage.source_id.startswith("long-")
    assert PHRASE_NOTE in run(g.retrieve("where is the linear api key")).context


def test_search_finds_an_emoji_name_and_arabic_words_with_or_without_the_article():
    g = fresh_graph("search-script")
    run(g.entities.create("🚀🔥", "Project"))
    none = {"entities": [], "relations": []}
    run(g.insert.text("مدرسة كبيرة", source_id="bare", facts=none))
    run(g.insert.text("زرت المدرسة", source_id="article", facts=none))
    assert [h.id for h in run(g.search("🚀🔥", kinds=("entity",))).hits] == [ids.entity_id("Project", "🚀🔥")]
    for query in ("مدرسة", "المدرسة", "بالمدرسة"):
        found = run(g.search(query, kinds=("passage",))).hits
        assert sorted(h.passage.source_id for h in found) == ["article", "bare"], query


def test_search_and_retrieve_say_a_query_of_stopwords_has_no_terms():
    g = fresh_graph("search-terms")
    run(g.entities.create("Ann Lee", "Person"))
    for query in ("where is it", "what is a", "I", "?!", "."):
        assert (run(g.search(query)).reason, run(g.retrieve(query)).reason) == ("no_terms", "no_terms"), query
    assert run(g.search("\U0001f680")).reason == "no_matches"
    assert (run(g.search("zebra")).reason, run(g.retrieve("zebra")).reason) == ("no_matches", "no_seeds_matched")


def test_phrase_bonus_needs_the_words_next_to_each_other_in_one_sentence_as_written():
    g = fresh_graph("search")
    texts = {
        "phrase": "Rotate the API key monthly.",
        "break": "API. Key rotation.",
        "ordered": "API key rotation.",
        "reversed": "Rotation API key.",
        "camel": "apiKey unrelated vaultToken.",
        "twin": "vaultToken unrelated apiKey.",
    }
    for source, text in texts.items():
        run(g.insert.text(text, source_id=source))

    def scores(query):
        return {h.passage.source_id: h.score for h in run(g.search(query, kinds=["passage"])).hits}

    assert scores("api key")["phrase"] > scores("api key")["break"]
    camel = scores("apiKey rotation")
    assert camel["ordered"] > camel["reversed"]
    split = fresh_graph("search")
    run(split.insert.text("api key rotation.", source_id="b"))
    run(split.insert.text("rotation api key.", source_id="a"))
    assert run(split.retrieve("apiKey rotation")).context.splitlines()[0] == "SOURCE | api key rotation."
    vault = scores("key vault")
    assert vault["camel"] == vault["twin"]
    run(g.insert.text("alpha\u00adBeta notes.", source_id="soft"))
    found = run(g.search("alpha beta", kinds=["passage"])).hits
    assert [(h.passage.source_id, h.matched) for h in found] == [("soft", ["alpha", "beta"])]


def test_a_full_passage_cache_drops_every_eighth_entry(monkeypatch):
    monkeypatch.setattr(retrieval, "_PASSAGE_CACHE", 16)
    cache = {}
    for i in range(17):
        retrieval._remember(cache, str(i), i)
    assert list(cache.values()) == [i for i in range(17) if i not in (0, 8)]


def test_search_and_retrieve_tokenize_each_passage_once(monkeypatch):
    g = fresh_graph("search")
    g.store.passage_index = None
    texts = ["Ann charges every card on Monday.", "Bob paints murals in Zurich on Fridays."]
    for i, text in enumerate(texts):
        run(g.insert.text(text, source_id=f"s{i}"))
    retrieval._passage_docs.clear()
    first = run(g.search("charge card", kinds=["passage"]))
    cached = dict(retrieval._passage_docs)
    tokenized, chosen = [], []
    real, choose = retrieval._token_list, retrieval._choose_passages

    async def spy(*args):
        chosen.append(await choose(*args))
        return chosen[-1]

    monkeypatch.setattr(retrieval, "_token_list", lambda text: tokenized.append(text) or real(text))
    monkeypatch.setattr(retrieval, "_choose_passages", spy)
    assert run(g.search("charge card", kinds=["passage"])) == first
    assert "Ann charges every card" in run(g.retrieve("Ann charges card")).context
    assert [list(c) for c in chosen] == [[texts[0]]]
    assert len(cached) == len(texts)
    assert all(retrieval._passage_docs[key] is doc for key, doc in cached.items())
    assert not [t for t in tokenized if any(text in t for text in texts)]
