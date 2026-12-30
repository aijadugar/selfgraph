import pytest
from helpers import fresh_graph, run

from selfgraph import SelfGraph, SQLiteStore, retrieval

FILLER = "The committee met to discuss budgets, parking, lunch menus, and a long list of other small matters."


def quoted_sources(g, query, **options):
    records = run(g.retrieve(query, **options)).context_records
    versions = {v["id"]: v["source_id"] for v in run(g.store.match_nodes(g.namespace, "SourceVersion"))}
    return [versions[r.id.split(":chunk:")[0]] for r in records if r.kind == "passage"]


@pytest.fixture
def library():
    g = fresh_graph("linked")
    run(g.insert.text("The film Night Harbor was directed by Ilse Brandt.", source_id="film"))
    run(g.insert.text("Ilse Brandt grew up near the coast and studied in Tromso.", source_id="director"))
    for i in range(30):
        run(g.insert.text(f"A film about topic {i} was shown. {FILLER}", source_id=f"film-{i}"))
    yield g
    run(g.close())


@pytest.mark.parametrize("scan", [False, True])
def test_retrieve_follows_a_name_from_the_best_passage_to_the_next(library, scan):
    if scan:
        library.store.passage_index = None
    found = quoted_sources(library, "Who made the film Night Harbor?")
    assert found[0] == "film"
    assert "director" in found[:5]


@pytest.mark.parametrize("scan", [False, True])
def test_links_stay_within_the_wanted_sources(library, scan):
    if scan:
        library.store.passage_index = None
    question = "Who made the film Night Harbor?"
    assert quoted_sources(library, question, source_ids=["film", "director"]) == ["film", "director"]
    assert "director" not in quoted_sources(library, question, source_ids=["film", "film-1"])
    assert quoted_sources(library, question, max_passages=2) == quoted_sources(library, question)[:2]
    assert quoted_sources(library, question, max_passages=0) == []


@pytest.mark.parametrize("scan", [False, True])
def test_a_superseded_passage_a_name_leads_to_comes_last(library, scan):
    facts = {
        "entities": [{"type": "Person", "name": "Ilse Brandt"}, {"type": "City", "name": "Tromso"}],
        "relations": [{"from_entity": "person:ilse-brandt", "type": "LIVES_IN", "to_entity": "city:tromso"}],
    }
    run(library.insert.text("Ilse Brandt lives in Tromso.", source_id="old", facts=facts))
    (lives,) = [r for r in run(library.relations.list()).items if r.type == "LIVES_IN"]
    run(library.relations.end(lives.id))
    if scan:
        library.store.passage_index = None
    everything = run(library.retrieve("Who made the film Night Harbor?", budget_tokens=6000, max_passages=60))
    passages = [(r.source_id, r.labels) for r in everything.context_records if r.kind == "passage"]
    assert passages[0] == ("film", [])
    assert passages[-1] == ("old", ["superseded"])
    assert ("director", []) in passages[:5]
    assert "old" not in quoted_sources(library, "Who made the film Night Harbor?", max_passages=10)
    assert quoted_sources(library, "Who made the film Night Harbor?")[-1] == "old"


@pytest.mark.parametrize("scan", [False, True])
def test_passage_search_raises_what_a_name_leads_to_and_says_why(library, scan):
    if scan:
        library.store.passage_index = None
    question = "Who made the film Night Harbor?"
    hits = run(library.search(question, kinds=["passage"], explain=True)).hits
    film, director = hits[:2]
    assert [film.passage.source_id, director.passage.source_id] == ["film", "director"]
    assert director.matched == [] and director.via.model_dump() == {"id": film.id, "name": "Ilse Brandt"}
    assert "via" not in film.model_dump() and film.parts.link == 0
    assert director.parts.words == director.parts.phrase == 0 < director.parts.link
    assert [h.score for h in hits] == sorted((h.score for h in hits), reverse=True)
    for hit in hits:
        parts = hit.parts
        assert hit.score == pytest.approx(parts.words + parts.substring + parts.phrase + parts.link, abs=1e-8)
    assert [h.id for h in run(library.search(question, kinds=["passage"], k=2)).hits] == [h.id for h in hits[:2]]
    dated = run(library.search(question, kinds=["passage"], as_of="2100-01-01", explain=True)).hits
    assert [h.model_dump() for h in dated] == [h.model_dump() for h in hits]
    some = run(library.search(question, kinds=["passage"], source_ids=["film", "film-1"])).hits
    assert [h.passage.source_id for h in some] == ["film", "film-1"] and not any(h.via for h in some)
    ranked = run(library.search(question, kinds=["passage"], rerank="lexical", explain=True)).hits
    assert [h.score for h in ranked if h.via] == [0] and all(h.parts.rerank == h.score for h in ranked)


@pytest.mark.parametrize("scan", [False, True])
def test_a_link_never_lowers_a_score_and_leaves_a_search_with_entities_alone(library, scan):
    if scan:
        library.store.passage_index = None
    question = "Who made the film Night Harbor?"
    run(library.insert.text("Ilse Brandt made a second film.", source_id="second"))
    both = [h for h in run(library.search(question, k=100, explain=True)).hits if h.kind == "passage"]
    linked = {h.id: h for h in run(library.search(question, kinds=["passage"], k=100, explain=True)).hits}
    assert not any(h.via for h in both) and all(h.matched and h.parts.link == 0 for h in both)
    assert all(linked[h.id].score == pytest.approx(h.score + linked[h.id].parts.link, abs=1e-8) for h in both)
    (second,) = [h for h in linked.values() if h.passage.source_id == "second"]
    assert second.matched and second.via.name == "Ilse Brandt" and second.parts.words > 0 < second.parts.link


def test_a_linked_text_in_two_sections_is_one_hit():
    g = fresh_graph("linked-twins")
    run(g.insert.text("The film Night Harbor was directed by Ilse Brandt.", source_id="film"))
    for i in range(2):
        run(g.insert.text(f"# Part {i}\n\nIlse Brandt grew up here.", source_id=f"twin-{i}", chunking="markdown"))
    run(g.insert.text(f"Another film. {FILLER}", source_id="other"))
    hits = run(g.search("Night Harbor film", kinds=["passage"])).hits
    assert sorted(h.passage.source_id for h in hits if h.via) in (["twin-0"], ["twin-1"], ["twin-0", "twin-1"])
    assert len({h.passage.text for h in hits}) == len(hits)
    run(g.close())


PEOPLE = [
    "Ilse Brandt",
    "Omar Keita",
    "Lena Voss",
    "Ravi Menon",
    "Nora Lind",
    "Ivo Marsh",
    "Ada Brook",
    "Tom Reyes",
    "Mia Castor",
    "Leo Hahn",
    "Uma Patel",
    "Kai Lund",
]


def test_a_link_to_a_repeated_text_keeps_the_copy_that_matched():
    g = fresh_graph("linked-copies")
    run(g.insert.text(f"The film Night Harbor was made by {', '.join(PEOPLE)}.", source_id="film"))
    for name in PEOPLE:
        text = f"# Notes\n\n## Life\n\n{name} grew up here.\n\n# Film\n\n## Life\n\n{name} grew up here."
        run(g.insert.text(text, source_id=name, chunking="markdown"))
    both = [h for h in run(g.search("Night Harbor film", k=100)).hits if h.kind == "passage"]
    linked = {h.id: h for h in run(g.search("Night Harbor film", kinds=["passage"], k=100)).hits}
    assert len(both) == len(linked) == 13 and sum(h.via is not None for h in linked.values()) == 12
    assert all(linked[h.id].score >= h.score and linked[h.id].matched == h.matched for h in both)
    run(g.close())


def test_a_text_that_two_sources_repeat_does_not_raise_itself():
    g = fresh_graph("linked-self")
    for source in ("first", "second"):
        run(g.insert.text(f"A harbor film by {', '.join(PEOPLE)}.", source_id=source))
    for i in range(12):
        run(g.insert.text(f"A film about topic {i} was shown. {FILLER}", source_id=f"film-{i}"))
    hits = run(g.search("harbor", kinds=["passage"], explain=True)).hits
    assert [(h.via, h.parts.link) for h in hits] == [(None, 0)]
    run(g.close())


def test_a_name_many_passages_share_links_nothing():
    g = fresh_graph("common")
    run(g.insert.text("The film Night Harbor was shown by Acme and Ilse Brandt.", source_id="film"))
    run(g.insert.text("Ilse Brandt grew up near the coast.", source_id="director"))
    for i in range(70):
        run(g.insert.text(f"Acme sells item {i}. {FILLER}", source_id=f"item-{i}"))
    assert quoted_sources(g, "Night Harbor") == ["film", "director"]
    run(g.close())


def test_after_the_three_best_each_source_is_quoted_before_any_is_quoted_again():
    g = fresh_graph("spread")
    long = "\n\n".join(f"Invoice retry policy, part {i}. " + FILLER * 8 for i in range(6))
    run(g.insert.text(long, source_id="long", chunk_size=200, chunk_overlap=0))
    run(g.insert.text("The invoice retry owner is on call.", source_id="short"))
    found = quoted_sources(g, "invoice retry policy", budget_tokens=4000)
    assert found.count("long") > 3
    assert "short" in found[:4]
    run(g.close())


def test_two_of_the_three_best_passages_in_one_source_are_both_quoted():
    g = fresh_graph("guide")
    parts = ["Rotate the signing key with keyctl every month.", "Rotate the signing key by hand after a leak."]
    guide = "\n\n".join(f"# {name}\n\n{part}" for name, part in zip(["Monthly", "Leaks"], parts, strict=True))
    run(g.insert.text(guide, source_id="guide", chunking="markdown"))
    for i in range(25):
        run(g.insert.text(f"Note {i} on the signing key. {FILLER}", source_id=f"note-{i}"))
    for budget in (3000, 100_000):
        found = run(g.retrieve("rotate the signing key", budget_tokens=budget))
        assert all(part in found.context for part in parts)
        order = quoted_sources(g, "rotate the signing key", budget_tokens=budget)
        assert order[:3].count("guide") == 2 and len(order) > 6
    run(g.close())


@pytest.mark.parametrize("rerank", ["off", "lexical"])
def test_a_fact_is_kept_before_relations_that_only_name_two_things_together(rerank):
    g = fresh_graph("bare")
    others = [f"Ann Banks {i}" for i in range(20)]
    facts = {
        "entities": [{"type": "Person", "name": name} for name in ("Ann", "Bo", *others)],
        "relations": [
            {"from_entity": "person:ann", "type": "OWES_MONEY_TO", "to_entity": "person:bo"},
            *(
                {"from_entity": "person:ann", "type": "RELATED_TO", "to_entity": f"person:{name.lower()}"}
                for name in others
            ),
        ],
    }
    run(g.insert.text("Ann met everyone at the bank.", source_id="met", facts=facts))
    for i in range(12):
        run(g.insert.text(f"Ann Banks note {i}. {FILLER * 2}", source_id=f"note-{i}"))
    found = run(g.retrieve("Ann Banks", budget_tokens=600, rerank=rerank, k=30))
    types = {r.id: r.type for r in found.subgraph.relations}
    shown = [types[r.id] for r in found.context_records if r.kind == "relation"]
    assert set(types.values()) == {"OWES_MONEY_TO", "RELATED_TO"}
    assert shown[:1] == ["OWES_MONEY_TO"]
    run(g.close())


@pytest.mark.parametrize("rerank", ["off", "lexical"])
def test_every_entity_line_with_properties_keeps_its_space(rerank):
    g = fresh_graph("titles")
    titles = {"Ann": "CTO", "Bo": "Head of Sales", "Cy": "Security Lead"}
    people = [{"type": "Person", "name": n, "properties": {"title": t}} for n, t in titles.items()]
    run(g.insert.facts({"entities": people}))
    for i in range(30):
        run(g.insert.text(f"Ann, Bo and Cy met {i}.", source_id=f"note-{i}"))
    for budget in (150, 250, 300):
        found = run(g.retrieve("titles of Ann, Bo and Cy", budget_tokens=budget, rerank=rerank))
        assert [t for t in titles.values() if f"{{title={t}}}" not in found.context] == []
    assert sum(r.kind == "passage" for r in found.context_records) > 20
    run(g.close())


def test_a_fact_keeps_its_space_when_the_format_is_longer_than_the_prompt():
    g = fresh_graph("longer-format")
    owes = {"id": "relation:owes", "from_entity": "person:ann", "type": "OWES_MONEY_TO", "to_entity": "person:bo"}
    entities = [{"type": "Person", "name": name} for name in ("Ann", "Bo")]
    run(g.insert.facts({"entities": entities, "relations": [owes]}))
    for i in range(24):
        run(g.insert.text(f"Ann wrote note {i}. {FILLER}", source_id=f"note-{i}"))
    missing = []
    for format in ("compact", "markdown", "json"):
        for budget in range(300, 1001, 50):
            found = run(g.retrieve("what did Ann write in a note", budget_tokens=budget, context_format=format))
            missing += [(format, budget)] * ("relation:owes" not in [r.id for r in found.context_records])
        assert sum(r.kind == "passage" for r in found.context_records) >= 9
    assert missing == []
    run(g.close())


def test_a_name_at_the_end_of_a_sentence_links():
    g = fresh_graph("sentence")
    run(g.insert.text("The film Night Harbor was directed by Ilse Brandt. Production began in May.", source_id="film"))
    run(g.insert.text("Ilse Brandt grew up near the coast.", source_id="director"))
    run(g.insert.text(FILLER, source_id="other"))
    assert quoted_sources(g, "Night Harbor") == ["film", "director"]
    run(g.close())


def test_a_corpus_over_the_passage_cache_is_read_again_for_the_same_answer(library, monkeypatch):
    library.store.passage_index = None
    expected = run(library.retrieve("Who made the film Night Harbor?")).context
    monkeypatch.setattr(retrieval, "_PASSAGE_CACHE", 5)
    retrieval._passage_docs.clear()
    assert run(library.retrieve("Who made the film Night Harbor?")).context == expected
    assert "director" in quoted_sources(library, "Who made the film Night Harbor?")[:5]
    assert len(retrieval._passage_docs) <= 5


def test_a_query_that_leads_to_no_names_reads_a_large_corpus_once(library, monkeypatch):
    library.store.passage_index = None
    monkeypatch.setattr(retrieval, "_PASSAGE_CACHE", 5)
    reads = []
    read = retrieval._PassageScan._read
    monkeypatch.setattr(retrieval._PassageScan, "_read", lambda scan: reads.append(scan) or read(scan))
    run(library.retrieve("zebra quilt"))
    assert len(reads) == 1


def test_the_word_index_reads_a_common_name_only_up_to_the_limit(tmp_path):
    path = str(tmp_path / "g.sqlite")
    other = SelfGraph(store=SQLiteStore(path), namespace="other")
    run(other.insert.text("Ilse Brandt lives elsewhere.", source_id="other"))
    run(other.search("Ilse", kinds=["passage"]))
    run(other.close())
    g = SelfGraph(store=SQLiteStore(path), namespace="here")
    for i in range(30):
        run(g.insert.text(f"Acme sells item {i}.", source_id=f"item-{i}"))
    for i in range(3):
        run(g.insert.text(f"Ilse Brandt, edition {i}.", source_id="edited", replace_source=True))
    run(g.search("Acme", kinds=["passage"]))
    acme, ilse, nobody = run(g.store.passage_holders("here", [["acme"], ["brandt", "ilse"], ["acme", "ilse"]], 5))
    assert (len(acme), len(ilse), nobody) == (6, 1, set())
    run(g.close())


def test_passages_take_the_space_of_relations_that_only_say_two_things_are_related():
    people = [{"type": "Person", "name": f"Person Number {i}"} for i in range(60)]
    ids = [f"person:person-number-{i}" for i in range(60)]
    for relation, properties, says_more in [
        ("RELATED_TO", {}, False),
        ("KNOWS", {}, True),
        ("RELATED_TO", {"since": 2020}, True),
    ]:
        g = fresh_graph("space")
        links = [
            {"from_entity": ids[0], "type": relation, "to_entity": other, "properties": properties} for other in ids[1:]
        ]
        run(g.insert.facts({"entities": people, "relations": links}))
        for i in range(12):
            run(g.insert.text(f"Person Number 0 wrote note {i}. {FILLER * 3}", source_id=f"note-{i}", facts={}))
        records = run(g.retrieve("Person Number 0 note", budget_tokens=1000)).context_records
        kinds = [r.kind for r in records]
        passages = kinds.count("passage")
        assert kinds[:passages] == ["passage"] * passages
        if says_more:
            assert kinds.count("relation") >= 10
            assert passages <= 8
        else:
            assert passages >= 10
        run(g.close())


def test_a_passage_about_the_subject_beats_one_that_only_names_it():
    g = fresh_graph("subject")
    about = "The cache has one folder. Clear the cache by hand. Move the cache to a new disk. Share the cache in CI."
    run(g.insert.text(about, source_id="about"))
    run(
        g.insert.text(
            "Every release of the tool writes a few files to the cache and a short note to the team page.",
            source_id="names",
        )
    )
    for i in range(12):
        note = "release" if i < 4 else "meeting"
        run(
            g.insert.text(
                f"Plan {i} for the next {note} was agreed by all of the people who came on that day.",
                source_id=f"plan-{i}",
            )
        )
    assert quoted_sources(g, "how does the cache work after a release")[:2] == ["about", "names"]
    run(g.close())
