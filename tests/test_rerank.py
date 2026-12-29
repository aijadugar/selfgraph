import math
import time
from datetime import datetime, timezone
from functools import partial

import pytest
from helpers import cli, fresh_graph, kuzu_main, mcp_session, run

from selfgraph import Extraction, ValidationError, _ops

LINKS = [("WORKS_AT", "company:acme"), ("LIVES_IN", "city:paris"), ("LIKES", "fruit:mango")]
PLACES = [("Person", "Ann"), ("Company", "Acme"), ("City", "Paris"), ("Fruit", "Mango")]
LEXICAL = [
    "GRAPH [unsourced] | Ann -[LIVES_IN]-> Paris",
    "GRAPH | Paris [City]",
    "GRAPH | Ann [Person]",
    "GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme",
    "GRAPH [unsourced] | Ann -[LIKES]-> Mango",
    "GRAPH | Acme [Company]",
    "GRAPH | Mango [Fruit]",
]


NOTES = [
    "Ann leads the Paris office.",
    "Ann leads the Paris office now.",
    "Today Ann leads the Paris office.",
    "Ann joined from Oslo in May.",
]
VARIED = [NOTES[0], NOTES[3], NOTES[1], NOTES[2]]

LIVES_IN = {"type": "LIVES_IN", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["City"]}}


class Judge:
    async def generate(self, *, system, user, output):
        return output()


class Embedder:
    def __init__(self):
        self.calls = []

    async def embed(self, texts):
        self.calls.append(list(texts))
        return [[t.lower().count("mango"), 1.0] for t in texts]


class Reranker:
    def __init__(self, scores=None):
        self.scores = scores

    async def score(self, query, texts):
        return self.scores if self.scores is not None else [len(t) for t in texts]


class NoEntities:
    async def extract(self, document):
        return Extraction()


def notes(g):
    for i, text in enumerate(NOTES):
        run(g.insert.text(text, source_id=f"note{i}"))
    return g


def places(**kwargs):
    g = fresh_graph("rerank", **kwargs)
    run(g.insert.facts({"entities": [{"type": t, "name": n} for t, n in PLACES]}))
    run(g.insert.facts({"relations": [{"from_entity": "person:ann", "type": t, "to_entity": e} for t, e in LINKS]}))
    return g


def test_levels_pick_the_rerank_tier_and_the_cap_lowers_it():
    assert fresh_graph("rerank", level="light").tiers["rerank"] == "off"
    assert fresh_graph("rerank", level="max", llm=Judge()).tiers["rerank"] == "lexical"
    assert fresh_graph("rerank", level="max", llm=Judge(), embedder=Embedder()).tiers["rerank"] == "embeddings"
    capped = fresh_graph("rerank", max_tier="balanced", embedder=Embedder(), rerank="embeddings")
    assert capped.tiers["rerank"] == "lexical"
    assert fresh_graph("rerank", reranker=Reranker()).tiers["rerank"] == "custom"
    assert fresh_graph("rerank", reranker=Reranker(), rerank="lexical").tiers["rerank"] == "lexical"
    with pytest.raises(ValidationError, match="rerank 'embeddings' needs an embedder") as caught:
        fresh_graph("rerank", rerank="embeddings")
    assert caught.value.code == "embedder_required"
    with pytest.raises(ValidationError, match="reranker must have a score method, got object"):
        fresh_graph("rerank", reranker=object())
    with pytest.raises(ValidationError, match="rerank must be one of off, lexical, embeddings, got 'best'"):
        run(fresh_graph("rerank").retrieve("Ann", rerank="best"))


def test_numbers_and_evidence_follow_the_reranked_order():
    cited = run(places().retrieve("Ann Paris", rerank="lexical", numbered=True))
    assert [e.n for e in cited.evidence] == list(range(1, len(LEXICAL) + 1))
    assert [e.text for e in cited.evidence] == [line.partition(" | ")[2] for line in LEXICAL]
    assert cited.context.splitlines()[:2] == [
        "GRAPH [unsourced] #1 | Ann -[LIVES_IN]-> Paris",
        "GRAPH #2 | Paris [City]",
    ]
    assert (cited.evidence[1].kind, cited.evidence[1].id) == ("entity", "city:paris")


def test_lexical_reranks_the_context_before_the_budget_and_keeps_the_subgraph():
    g = places()
    off = run(g.retrieve("Ann Paris"))
    ranked = run(g.retrieve("Ann Paris", rerank="lexical"))
    assert ranked.tiers["rerank"] == "lexical"
    assert ranked.context.splitlines() == LEXICAL
    assert sorted(off.context.splitlines()) == sorted(LEXICAL)
    assert (ranked.seeds, ranked.subgraph) == (off.seeds, off.subgraph)
    tight = run(g.retrieve("Ann Paris", rerank="lexical", budget_tokens=22)).context.splitlines()
    assert tight == LEXICAL[: len(tight)]
    assert "GRAPH | Paris [City]" in tight
    assert "GRAPH | Paris [City]" not in run(g.retrieve("Ann Paris", budget_tokens=22)).context


def test_lexical_rerank_does_not_score_the_entity_type_label():
    g = fresh_graph("rerank-type")
    firms = [f"Firm{i}" for i in range(6)]
    entities = [{"type": "Person", "name": "Ann"}, *({"type": "Company", "name": n} for n in ["Acme", *firms])]
    links = [("WORKS_AT", "Acme"), *(("VISITED", n) for n in firms)]
    relations = [{"from_entity": "person:ann", "type": t, "to_entity": f"company:{n.lower()}"} for t, n in links]
    run(g.insert.facts({"entities": entities, "relations": relations}))
    context = run(g.retrieve("which company employs Ann", rerank="lexical", budget_tokens=60)).context
    assert "Ann -[WORKS_AT]-> Acme" in context


@pytest.mark.parametrize("rerank", ["off", "lexical"])
def test_diversity_moves_repeated_records_down_before_the_budget(rerank):
    g = notes(fresh_graph("rerank", extractor=NoEntities(), rerank=rerank))
    plain = run(g.retrieve("Ann Paris office"))
    assert [r.text for r in plain.context_records] == NOTES
    varied = run(g.retrieve("Ann Paris office", diversity=0.8, numbered=True))
    assert [e.text for e in varied.evidence] == VARIED
    assert [e.n for e in varied.evidence] == [1, 2, 3, 4]
    assert varied.tiers == plain.tiers
    tight = [run(g.retrieve("Ann Paris office", budget_tokens=24, diversity=d)) for d in (0, 0.8)]
    assert [[r.text for r in found.context_records][:2] for found in tight] == [NOTES[:2], VARIED[:2]]
    assert all(len(found.context_records) < len(NOTES) for found in tight)


def test_context_records_carry_the_rerank_score_only_when_a_tier_ran():
    g = places(reranker=Reranker())
    ranked = run(g.retrieve("Ann", numbered=True)).context_records
    assert [r.score for r in ranked] == [float(len(r.text)) for r in ranked]
    for options in ({"rerank": "off"}, {"rerank": "off", "diversity": 0.5}):
        assert {r.score for r in run(g.retrieve("Ann", **options)).context_records} == {None}


def test_diversity_scales_reranker_scores_too_far_apart_to_subtract():
    g = notes(fresh_graph("rerank", extractor=NoEntities(), reranker=Reranker([1e308, 9e307, 8e307, -1e308])))
    assert [r.text for r in run(g.retrieve("Ann Paris office", diversity=0.8)).context_records] == VARIED


def test_diversity_reorders_graph_records_and_keeps_the_subgraph():
    g = places()
    plain = run(g.retrieve("Ann Paris", rerank="lexical"))
    varied = run(g.retrieve("Ann Paris", rerank="lexical", diversity=1))
    assert varied.context.splitlines()[:3] == [LEXICAL[0], LEXICAL[5], LEXICAL[6]]
    assert sorted(varied.context.splitlines()) == sorted(LEXICAL)
    assert (varied.seeds, varied.subgraph) == (plain.seeds, plain.subgraph)


@pytest.mark.parametrize(
    ("value", "problem"),
    [
        (1.5, "between 0 and 1, got 1.5"),
        (-0.1, "between 0 and 1, got -0.1"),
        (math.nan, "a finite number"),
        (True, "a number, got bool"),
    ],
)
def test_diversity_outside_zero_to_one_is_rejected(value, problem):
    with pytest.raises(ValidationError, match=f"diversity must be {problem}") as caught:
        run(fresh_graph("rerank").retrieve("Ann", diversity=value))
    assert caught.value.field == "diversity"


def test_cli_and_mcp_pass_diversity(capsys):
    g = notes(fresh_graph("rerank", extractor=NoEntities()))
    found = cli(g, ["retrieve", "Ann Paris office", "--diversity", "0.8"], capsys)
    assert [r["text"] for r in found["context_records"]] == VARIED
    with mcp_session("rerank") as srv:
        for i, text in enumerate(NOTES):
            run(srv.insert_text(text, source_id=f"note{i}"))
        found = run(srv.retrieve("Ann Paris office", diversity=0.8, include_subgraph=True))
        assert [r["text"] for r in found["context_records"] if r["kind"] == "passage"] == VARIED


def test_embeddings_and_a_custom_reranker_order_the_records():
    embedder = Embedder()
    g = places(embedder=embedder)
    order = [line.partition(" | ")[2] for line in run(g.retrieve("mango")).context.splitlines()]
    lines = run(g.retrieve("mango", rerank="embeddings")).context.splitlines()
    assert lines[:2] == ["GRAPH [unsourced] | Ann -[LIKES]-> Mango", "GRAPH | Mango [Fruit]"]
    assert embedder.calls == [["mango"], order]
    custom = run(places(reranker=Reranker()).retrieve("Ann")).context.splitlines()
    assert custom == sorted(custom, key=lambda line: -len(line.partition(" | ")[2]))
    with pytest.raises(ValidationError, match="reranker returned 1 scores for 7 records"):
        run(places(reranker=Reranker([1.0])).retrieve("Ann"))
    with pytest.raises(ValidationError, match="reranker scores must be finite numbers"):
        run(places(reranker=Reranker([math.nan] * 7)).retrieve("Ann"))


class Meaning:
    def __init__(self):
        self.texts = []

    async def embed(self, texts):
        self.texts += texts
        return [[1.0, 0.0] if "refund" in t or t == "invoice retry policy" else [0.0, 1.0] for t in texts]


def test_embeddings_choose_a_passage_the_words_rank_too_low():
    embedder = Meaning()
    g = fresh_graph("rerank", extractor=NoEntities(), embedder=embedder)
    for i in range(3):
        run(g.insert.text(f"Invoice retry policy {i}.", source_id=f"best{i}"))
    for i in range(30):
        run(g.insert.text(f"The policy of team {i} on lunch.", source_id=f"note{i}"))
    late = "When a customer asks for a refund, the policy of the billing team is to pay it back in ten days."
    run(g.insert.text(late, source_id="late"))
    plain = [
        r.text
        for r in run(g.retrieve("invoice retry policy", budget_tokens=250)).context_records
        if r.kind == "passage"
    ]
    assert late not in plain
    found = run(g.retrieve("invoice retry policy", budget_tokens=250, rerank="embeddings")).context_records
    chosen = {r.text: r.score for r in found if r.kind == "passage"}
    assert list(chosen)[:3] == plain[:3]
    assert (chosen[plain[0]], chosen[late]) == (0.0, 1.0)
    assert len(chosen) > 20
    assert sorted(embedder.texts) == sorted(set(embedder.texts))


def test_cli_rerank_embeddings_points_at_the_sdk(tmp_path, capsys):
    assert kuzu_main(tmp_path, "retrieve", "--rerank", "embeddings", "Ada") == 2
    err = capsys.readouterr().err
    assert "rerank 'embeddings' needs an embedder: the CLI cannot take one; use --rerank lexical" in err


def test_lexical_retrieve_ranks_code_parts_above_a_partial_match():
    g = fresh_graph("rerank")
    run(g.insert.facts({"entities": [{"type": "Function", "name": n} for n in ("parser", "HTTP2Parser")]}))
    found = run(g.retrieve("http parser", rerank="lexical", numbered=True))
    assert found.evidence[0].text == "HTTP2Parser [Function]"


def lives(city, year, **fields):
    entities = [{"type": "Person", "name": "Ann"}, {"type": "City", "name": city}]
    relation = {"from_entity": "person:ann", "type": "LIVES_IN", "to_entity": f"city:{city.lower()}"}
    return {"entities": entities, "relations": [{**relation, "event_time": f"{year}-03-01", **fields}]}


def moves(*cities, **options):
    g = fresh_graph("moves", schema={"relations": [LIVES_IN]}, contradiction="supersede", **options)
    for i, city in enumerate(cities):
        year = 2010 + i
        text = f"Ann lives in {city}." if i < len(cities) - 1 else f"In the spring Ann moved to {city} for a new job."
        run(g.insert.text(text, source_id=city, event_time=f"{year}-03-01", facts=lives(city, year)))
    return g


def quoted(g, query="Where does Ann live?", **options):
    records = run(g.retrieve(query, **options)).context_records
    return [(r.source_id, r.labels) for r in records if r.kind == "passage"]


def test_a_superseded_passage_is_marked_and_comes_last():
    g = moves("Hamburg", "Munich")
    ordered = [("Munich", []), ("Hamburg", ["superseded"])]
    for options in ({}, {"rerank": "lexical"}, {"diversity": 0.8}, {"strategy": "ppr"}):
        assert quoted(g, **options) == ordered
    assert quoted(g, None, entity_ids=["person:ann"]) == ordered
    for fmt in ("prompt", "compact", "markdown"):
        context = run(g.retrieve("Where does Ann live?", context_format=fmt)).context
        assert context.index("SOURCE | In the spring") < context.index("SOURCE [superseded] | Ann lives in Hamburg.")
    assert "Hamburg" not in run(g.retrieve("Where does Ann live?", budget_tokens=25)).context


def test_a_passage_is_judged_at_the_time_read():
    g = fresh_graph("moves", schema={"relations": [LIVES_IN]}, contradiction="supersede")
    run(g.insert.text("Ann lives in Hamburg.", source_id="Hamburg", event_time="2010", facts=lives("Hamburg", 2010)))
    time.sleep(0.01)
    known = datetime.now(timezone.utc)
    time.sleep(0.01)
    run(g.insert.text("Ann lives in Munich.", source_id="Munich", event_time="2012", facts=lives("Munich", 2012)))
    assert quoted(g, as_of="2011-06-01") == [("Hamburg", [])]
    assert quoted(g, known_at=known) == [("Hamburg", [])]
    assert quoted(g, as_of="2013-06-01") == [("Munich", []), ("Hamburg", ["superseded"])]


def test_superseded_passages_do_not_take_the_places_of_current_ones():
    g = moves("Hamburg", "Berlin", "Paris", "Oslo", "Rome", "Madrid", "Lisbon", "Vienna", "Munich")
    for limit, options in ((6, {"max_passages": 6}), (9, {})):
        found = quoted(g, **options)
        assert found[0] == ("Munich", [])
        assert [labels for _, labels in found[1:]] == [["superseded"]] * (limit - 1)


def test_a_passage_that_backs_anything_current_is_not_superseded():
    g = moves("Hamburg", "Munich")
    old = lives("Hamburg", 2010)
    pick = {"title": "Ann picks the Hamburg flat", "actor_entity": "person:ann"}
    likes = {"from_entity": "person:ann", "type": "LIKES", "to_entity": "city:hamburg"}
    run(g.insert.text("Ann lives in Hamburg and likes it.", source_id="both", facts=old | {"decisions": [pick]}))
    run(
        g.insert.text(
            "Ann lives in Hamburg, a city she likes.",
            source_id="liked",
            facts=old | {"relations": [*old["relations"], likes]},
        )
    )
    run(g.insert.text("Ann lives by the sea.", source_id="plain", facts={"entities": old["entities"]}))
    marked = dict(quoted(g))
    assert marked == {"Munich": [], "both": [], "liked": [], "plain": [], "Hamburg": ["superseded"]}


def test_a_long_source_marks_only_the_chunk_a_superseded_fact_names():
    g = fresh_graph("moves", schema={"relations": [LIVES_IN]}, contradiction="supersede")
    text = "# Home\n\nAnn lives in Hamburg{}.\n\n# Work\n\nAnn lives for her work{}."
    insert = partial(g.insert.text, chunking="markdown")
    run(insert(text.format("", ""), source_id="unplaced", facts=lives("Hamburg", 2010)))
    placed = text.format(" by the lake", " there")
    stored = run(insert(placed, source_id="placed", facts={"entities": [{"type": "Person", "name": "Ann"}]}))
    home = f"{stored.source_version}:chunk:0"
    evidence = [{"source_id": "placed", "chunk_id": home}]
    run(insert(placed, source_id="placed", facts=lives("Hamburg", 2010, evidence=evidence)))
    run(g.insert.facts(lives("Munich", 2012)))
    records = run(g.retrieve("Where does Ann live?")).context_records
    assert len([r for r in records if r.kind == "passage"]) == 4
    assert [r.id for r in records if "superseded" in r.labels] == [home]


def test_a_current_copy_of_a_superseded_passage_stands_for_it():
    g = moves("Hamburg", "Munich")
    text = "Ann lives in Hamburg."
    likes = {"from_entity": "person:ann", "type": "LIKES", "to_entity": "city:hamburg"}
    entities = lives("Hamburg", 2010)["entities"]
    run(g.insert.text(text, source_id="Zcopy", facts={"entities": entities, "relations": [likes]}))
    assert dict(quoted(g)) == {"Munich": [], "Zcopy": []}
    assert quoted(g, "Hamburg") == [("Zcopy", []), ("Munich", [])]
    g = moves("Hamburg", "Munich")
    run(g.insert.text(text, source_id="Zcopy", facts={"entities": [], "relations": []}))
    assert dict(quoted(g)) == {"Munich": [], "Zcopy": []}


def test_embeddings_score_the_copy_that_stands_for_a_superseded_passage():
    class Near:
        async def embed(self, texts):
            return [[1.0, 0.0] if "Hamburg" in text or text == "Where does Ann live?" else [0.0, 1.0] for text in texts]

    g = moves("Hamburg", "Munich", embedder=Near())
    entities = lives("Hamburg", 2010)["entities"]
    likes = {"from_entity": "person:ann", "type": "LIKES", "to_entity": "city:hamburg"}
    run(g.insert.text("Ann lives in Hamburg.", source_id="copy", facts={"entities": entities, "relations": [likes]}))
    for i in range(30):
        run(g.insert.text(f"Where does Ann live? {i}", source_id=f"asked-{i}", facts={"entities": [], "relations": []}))
    records = run(g.retrieve("Where does Ann live?", rerank="embeddings")).context_records
    passages = {r.source_id: r for r in records if r.kind == "passage"}
    assert "Hamburg" not in passages
    assert passages["copy"].labels == [] and passages["copy"].score is not None
    g = fresh_graph("moves", schema={"relations": [LIVES_IN]}, contradiction="supersede", embedder=Near())
    for i in range(45):
        run(g.insert.text(f"ann live home {i}", source_id=f"old{i}", facts=lives(f"City {i}", 1950 + i)))
    run(g.insert.text("so ann, at last, has a home of her own up there.", source_id="now", facts=lives("Munich", 2012)))
    first = run(g.retrieve("ann live home", rerank="embeddings")).context_records[0]
    assert (first.source_id, first.labels, first.score) == ("now", [], 1.0)

    class Section:
        def __init__(self, name):
            self.name, self.calls = name, []

        async def embed(self, texts):
            self.calls.append(texts)
            return [[1.0, 0.0] if f"section: {self.name}]" in t or "Where" in t else [0.0, 1.0] for t in texts]

    for stale in ("One", "Two"):
        near = Section(stale)
        g = fresh_graph("moves", schema={"relations": [LIVES_IN]}, contradiction="supersede", embedder=near)
        assert run(g.retrieve("Where does Ann live?", rerank="embeddings")).context_records == [] == near.calls
        long = "The house by the harbour has a small garden and a view of the ships. " * 3
        options = {"chunking": "markdown", "chunk_size": 60, "chunk_overlap": 0}
        for name in ("One", "Two"):
            text = f"# {name}\n\n{long}\n\nAnn lives in Hamburg, near the old fish market."
            version = run(g.insert.text(text, source_id=name, facts={"entities": entities[:1]}, **options))
            if name == stale:
                chunks = run(g.store.match_nodes(g.namespace, "Chunk", limit=1000))
                held = [c["id"] for c in chunks if c["id"].startswith(version.source_version) and "fish" in c["text"]]
                evidence = [{"source_id": name, "chunk_id": held[0]}]
                run(g.insert.text(text, source_id=name, facts=lives("Hamburg", 2010, evidence=evidence), **options))
        run(g.insert.facts(lives("Munich", 2012)))
        records = run(g.retrieve("Where does Ann live?", rerank="embeddings")).context_records
        assert [(r.source_id, r.labels, r.score) for r in records if "fish market" in r.text] == [
            ("Two" if stale == "One" else "One", [], 0.0)
        ]


def test_a_current_passage_below_many_superseded_ones_is_still_quoted_first():
    g = fresh_graph("moves", schema={"relations": [LIVES_IN]}, contradiction="supersede")
    for i in range(45):
        run(g.insert.text(f"ann live home {i}", source_id=f"old{i}", facts=lives(f"City {i}", 1950 + i)))
    late = "after many years by the sea, she and her two dogs left; ann has found a home in the hills at last."
    run(g.insert.text(late, source_id="now", facts=lives("Munich", 2012)))
    for options in ({}, {"max_passages": 3}, {"rerank": "lexical"}):
        assert quoted(g, "ann live home", **options)[0] == ("now", []), options
    assert len(quoted(g, "ann live home")) == 40


def test_a_current_copy_under_another_section_stands_for_a_superseded_passage():
    g = fresh_graph("moves", schema={"relations": [LIVES_IN]}, contradiction="supersede")
    long = "The house by the harbour has a small garden and a view of the ships. " * 3
    options = {"chunking": "markdown", "chunk_size": 60, "chunk_overlap": 0}
    ann = {"entities": [{"type": "Person", "name": "Ann"}]}
    texts = {name: f"# {name}\n\n{long}\n\nAnn lives in Hamburg, near the old fish market." for name in ("One", "Two")}
    versions = {n: run(g.insert.text(t, source_id=n, facts=ann, **options)).source_version for n, t in texts.items()}
    chunks = run(g.store.match_nodes(g.namespace, "Chunk", limit=1000))
    copies = sorted((c["id"], c["section"]) for c in chunks if c["text"].strip().startswith("Ann lives"))
    assert [section for _, section in copies] in (["One", "Two"], ["Two", "One"])
    home, name = copies[0]
    assert home.startswith(versions[name])
    stale = lives("Hamburg", 2010, evidence=[{"source_id": name, "chunk_id": home}])
    run(g.insert.text(texts[name], source_id=name, facts=stale, **options))
    run(g.insert.facts(lives("Munich", 2012)))
    records = run(g.retrieve("Where does Ann live?")).context_records
    assert [(r.id, r.labels) for r in records if "fish market" in r.text] == [(copies[1][0], [])]


STATUS = (
    "Status: on leave until further notice, so please ask the team lead about open work and send no new tasks here."
)
HEATER = (
    "The office heater is broken. The heater in the office stays cold, and a broken office heater is for the landlord."
)


def split_sources(g, names, line):
    about = (
        "The unit is on the second floor of the north building and has twelve desks, two meeting rooms and a kitchen."
    )
    options = {"chunking": "markdown", "chunk_size": 40, "chunk_overlap": 0}
    for name in names:
        text = f"# {name}\n\n{about}\n\n{line}"
        run(g.insert.text(text, source_id=name, facts={"entities": [], "relations": []}, **options))
    chunks = run(g.store.match_nodes(g.namespace, "Chunk", limit=1000))
    assert sum(c["text"].strip() == line for c in chunks) == len(names)


def test_the_same_text_under_other_sections_is_quoted_with_the_section_asked_about_first():
    g = fresh_graph("status")
    people = ["Alice", "Bob", "Cy", "Dee", "Eva", "Finn", "Gus", "Hal"]
    split_sources(g, people, STATUS)
    for name in people:
        records = run(g.retrieve(f"is {name} on leave")).context_records
        found = [r.source_id for r in records if "further notice" in r.text]
        assert (found[0], sorted(found)) == (name, people)


def test_a_text_repeated_under_many_sections_takes_only_the_places_other_texts_leave():
    g = fresh_graph("heater")
    split_sources(g, [f"Unit {i}" for i in range(60)], HEATER)
    memos = [f"memo{i}" for i in range(4)]
    for i, name in enumerate(memos):
        run(g.insert.text(f"Memo {i} asks who repairs the office heater.", source_id=name))
    for options in ({}, {"rerank": "lexical"}, {"diversity": 0.5}, {"rerank": "lexical", "diversity": 0.5}):
        for budget in (400, 3000):
            records = run(g.retrieve("is the office heater broken", budget_tokens=budget, **options)).context_records
            passages = [r for r in records if r.kind == "passage"]
            assert {r.source_id for r in passages[:5]} > set(memos), options
            assert sum("stays cold" in r.text for r in passages) == len(passages) - 4 > 1, options


def test_a_long_superseded_source_reads_its_evidence_and_facts_once(monkeypatch):
    g = fresh_graph("moves", schema={"relations": [LIVES_IN]}, contradiction="supersede")
    text = "\n\n".join(f"# Home {i}\n\nAnn lives in Hamburg {i}." for i in range(80))
    insert = partial(g.insert.text, text, source_id="long", chunking="markdown")
    version = run(insert(facts={"entities": [{"type": "Person", "name": "Ann"}]})).source_version
    evidence = [{"source_id": "long", "chunk_id": f"{version}:chunk:{i}"} for i in range(80)]
    run(insert(facts=lives("Hamburg", 2010, evidence=evidence)))
    run(g.insert.facts(lives("Munich", 2012)))
    judged, reads = [], []
    superseded, match = _ops.superseded_facts, type(g.store).match_nodes

    async def facts(runner, ns, ids, as_of):
        judged.append(ids)
        return await superseded(runner, ns, ids, as_of)

    async def matched(self, ns, label, **options):
        if label == "Evidence" and "source_version" in (options.get("any_of") or {}):
            reads.append(options.get("skip", 0))
        return await match(self, ns, label, **options)

    monkeypatch.setattr(_ops, "superseded_facts", facts)
    monkeypatch.setattr(type(g.store), "match_nodes", matched)
    assert [labels for _, labels in quoted(g)] == [["superseded"]] * 40
    assert len(judged) == 1 and len(set(reads)) == len(reads) >= 1


def billing(g, reversed_count=4):
    run(g.insert.facts({"entities": [{"type": "Service", "name": "Billing"}]}))
    for i in range(reversed_count):
        run(
            g.decisions.create(
                f"Run Billing on database option {i}",
                id=f"decision:{i}",
                outcome_entity="service:billing",
                status="reversed",
                summary="picked for cost and speed after long talks in the team",
            )
        )
    run(g.decisions.create("Run Billing on CockroachDB", id="decision:9", outcome_entity="service:billing"))
    return g


def picked(g, **options):
    records = run(g.retrieve("Billing database", **options)).context_records
    return [r.id for r in records if r.kind == "decision"]


def test_reversed_decisions_come_after_the_others_at_the_same_distance():
    g = billing(fresh_graph("reversed"))
    behind = [f"decision:{i}" for i in range(4)]
    for options in ({}, {"rerank": "lexical"}, {"diversity": 0.8}, {"rerank": "lexical", "diversity": 0.8}):
        assert picked(g, **options) == ["decision:9", *behind]
        assert picked(g, budget_tokens=150, **options)[0] == "decision:9"
    assert [d.id for d in run(g.retrieve("Billing", max_nodes=1)).subgraph.decisions] == ["decision:9"]


def test_a_nearer_reversed_decision_stays_ahead_of_a_farther_one():
    g = billing(fresh_graph("reversed"), 1)
    run(g.insert.facts({"entities": [{"type": "Tool", "name": "Kafka"}]}))
    run(g.relations.create("service:billing", "USES", "tool:kafka"))
    run(g.decisions.create("Keep Kafka", id="decision:far", outcome_entity="tool:kafka"))
    assert picked(g) == ["decision:9", "decision:0", "decision:far"]


def test_a_decision_reversed_later_is_ranked_by_its_status_then():
    g = fresh_graph("reversed")
    run(g.insert.facts({"entities": [{"type": "Service", "name": "Billing"}]}))
    run(g.decisions.create("Run Billing on MySQL", id="decision:1", outcome_entity="service:billing"))
    run(g.decisions.create("Run Billing on Postgres", id="decision:2", outcome_entity="service:billing"))
    run(g.decisions.create("Freeze the database budget", id="decision:3"))
    time.sleep(0.01)
    then = datetime.now(timezone.utc)
    time.sleep(0.01)
    for i in (1, 3):
        run(g.decisions.update(f"decision:{i}", status="reversed"))
    assert picked(g) == ["decision:2", "decision:1", "decision:3"]
    past = run(g.retrieve("Billing database", as_of=then)).context_records
    assert [(r.id, r.labels) for r in past if r.kind == "decision"] == [
        (f"decision:{i}", ["unsourced"]) for i in (1, 2, 3)
    ]
