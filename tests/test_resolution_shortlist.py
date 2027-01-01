import random
from functools import lru_cache

import pytest
from helpers import FakeLLM, fresh_graph, run, utc

from selfgraph import DefaultResolver, Entity, LLMResolver, _ops, entity_id
from selfgraph import resolution as _resolution
from selfgraph.resolution import SameEntity, distinct_names, match_keys, name_similarity

SYLLABLES = ["ka", "ro", "mi", "ten", "sha", "lo", "vir", "dan", "el", "qu", "zor", "pex", "ul", "bri", "nat", "gor"]
BASES = ["jon smith", "acme corp", "international business machines", "gpt-4", "c++", "bank of america", "ßtraße"]


SEED = [
    {"type": "Person", "name": "Jonathan Smith", "aliases": ["Johnny"]},
    {"type": "Person", "name": "Katherine Zorkfuzzy"},
    {"type": "Person", "name": "Ada Lovelace", "external_ids": {"orcid": "0001"}},
    {"type": "Person", "name": "Bobby Tables Jr"},
    {"type": "Person", "name": "Employee1"},
    {"type": "Company", "name": "International Business Machines", "aliases": ["IBM"]},
    {"type": "Company", "name": "Bank of America"},
    {"type": "Company", "name": "Acme Corporation"},
    {"type": "Language", "name": "C++"},
    {"type": "Language", "name": "C#"},
    {"type": "Product", "name": "GPT-4"},
    {"type": "City", "name": "Straße"},
    {"type": "Thing", "name": "Globex"},
    {"type": "Person", "name": "李小龙"},
    {"type": "Company", "name": "東芝"},
    {"type": "City", "name": "Москва"},
]
BATCH = [
    {"type": "Person", "name": "Jonathon Smith"},
    {"type": "Person", "name": "Jonathan Smyth"},
    {"type": "Person", "name": "johnny"},
    {"type": "Person", "name": "A. Lovelace", "external_ids": {"orcid": "0001"}},
    {"type": "Person", "name": "Ada Lovelac"},
    {"type": "Person", "name": "Katherine Zorkdefault"},
    {"type": "Person", "name": "Kathy Zork"},
    {"type": "Person", "name": "Bobby Tables"},
    {"type": "Person", "name": "Bobby Tables Jr"},
    {"type": "Person", "name": "Employee2"},
    {"type": "Company", "name": "IBM Corp"},
    {"type": "Company", "name": "America Bank"},
    {"type": "Company", "name": "Acme Corp"},
    {"type": "Company", "name": "Acme Corporaton"},
    {"type": "Company", "name": "Globex Inc"},
    {"type": "Language", "name": "C"},
    {"type": "Product", "name": "GPT-4o"},
    {"type": "City", "name": "STRASSE"},
    {"type": "City", "name": "Strase"},
    {"type": "Thing", "name": "IBM"},
    {"type": "Thing", "name": "Globexx"},
]


class FullDefault(DefaultResolver):
    pass


class FullLLM(LLMResolver):
    pass


def _judge() -> FakeLLM:
    """A fake LLM that answers by the prompt's code point sum, so both runs get the same answer for the same question.

    @return (FakeLLM): the judge.
    """
    return FakeLLM({"SameEntity": lambda _system, user: SameEntity(same=sum(map(ord, user)) % 3 != 0)})


def _decisions(resolver) -> tuple[list[tuple[str, str, str, float]], list[str], list[bool]]:
    """Insert the varied batch over the seed and return its merge decisions, the entity ids it wrote, and the offers.

    @param resolver (Any): the resolver for the batch insert; its resolve is wrapped to record what it is handed.
    @return (tuple[list[tuple[str, str, str, float]], list[str], list[bool]]): the sorted merges, the sorted entity
        ids, and per entity handed to the resolver whether it shares a match key with the candidate.
    """
    offered: list[bool] = []
    resolve = resolver.resolve

    async def counted(candidate, existing):
        keys = match_keys(candidate.name, candidate.aliases, candidate.external_ids)
        offered.extend(not keys.isdisjoint(match_keys(e.name, e.aliases, e.external_ids)) for e in existing)
        return await resolve(candidate, existing)

    resolver.resolve = counted
    g = fresh_graph("short")
    run(g.insert.facts({"entities": SEED}, resolver="exact"))
    result = run(g.insert.facts({"entities": BATCH}, resolver=resolver))
    merges = sorted((m.absorbed_id, m.survivor_id, m.reason, m.confidence) for m in result.merges)
    return merges, sorted(e.id for e in result.entities), offered


@pytest.mark.parametrize(
    ("shortlisted", "full", "reasons"),
    [
        (DefaultResolver(), FullDefault(), {"alias", "external_id"}),
        (DefaultResolver(fuzzy=True), FullDefault(fuzzy=True), {"alias", "external_id", "similarity"}),
        (DefaultResolver(fuzzy=True, threshold=0.6), FullDefault(fuzzy=True, threshold=0.6), {"similarity"}),
        (LLMResolver(_judge()), FullLLM(_judge()), {"alias", "llm"}),
        (LLMResolver(_judge(), band=(0.3, 0.95)), FullLLM(_judge(), band=(0.3, 0.95)), {"llm"}),
    ],
)
def test_833_shortlist_keeps_every_merge_decision(shortlisted, full, reasons):
    merges, ids, offered = _decisions(shortlisted)
    full_merges, full_ids, full_offered = _decisions(full)
    assert (merges, ids) == (full_merges, full_ids)
    assert len(offered) < len(full_offered)
    assert all(offered) or getattr(shortlisted, "fuzzy", True)
    assert reasons <= {reason for _, _, reason, _ in merges}


def test_833_fuzzy_resolution_scores_only_a_shortlist(monkeypatch):
    calls: list[str] = []
    for scorer in ("distinct_names", "name_similarity"):
        real = getattr(_resolution, scorer)
        monkeypatch.setattr(_resolution, scorer, lambda a, b, *rest, real=real: calls.append(b) or real(a, b, *rest))
    names = [f"{_word(i)} {_word(i * 7 + 3)}" for i in range(400)]
    g = fresh_graph("short")
    run(g.insert.facts({"entities": [{"type": "Person", "name": n} for n in names]}, resolver="exact"))
    calls.clear()
    batch = [{"type": "Person", "name": f"{names[5]}s"}, {"type": "Person", "name": "Quentin Oyelaran"}]
    result = run(g.insert.facts({"entities": batch}, resolver="fuzzy"))
    assert [(m.survivor_id, m.reason) for m in result.merges] == [(entity_id("Person", names[5]), "similarity")]
    assert len(calls) < 20


def test_a_resolver_that_scores_no_names_indexes_none(monkeypatch):
    indexed, real = [], _resolution._surface
    monkeypatch.setattr(_resolution, "_surface", lambda name: indexed.append(name) or real(name))
    g = fresh_graph("unscored")
    people = {"entities": [{"type": "Person", "name": f"{_word(i)} Unscored"} for i in range(20)]}
    run(g.insert.facts(people, resolver="default"))
    assert indexed == []
    run(g.insert.facts(people | {"entities": [{"type": "Person", "name": "Quentin Unscored"}]}, resolver="fuzzy"))
    assert "Quentin Unscored" in indexed


def test_833_shortlist_holds_every_name_a_similarity_floor_reaches():
    from selfgraph.resolution import _Offers

    rng = random.Random(833)
    at = utc(2024)
    offers = _Offers(lru_cache(maxsize=None)(_ops.entity_type_key))
    names = sorted({_mutate(rng, rng.choice(BASES)) for _ in range(250)})
    for i, name in enumerate(names):
        offers.add(Entity(id=f"e{i}", type="Person", name=name, created_at=at, updated_at=at), pooled=True)
    for _ in range(40):
        query = _mutate(rng, rng.choice(BASES))
        for floor in (0.3, 0.6, 0.8, 0.92, 1.0):
            reached = {f"e{i}" for i, name in enumerate(names) if name_similarity(query, name) >= floor}
            assert reached <= offers._similar(query, "person", floor), (query, floor)


def test_gated_shortlist_keeps_every_name_the_fuzzy_resolver_may_merge():
    from selfgraph.resolution import _Offers

    rng = random.Random(834)
    at = utc(2024)
    offers = _Offers(lru_cache(maxsize=None)(_ops.entity_type_key))
    names = sorted({_mutate(rng, rng.choice(BASES)) for _ in range(250)})
    for i, name in enumerate(names):
        offers.add(Entity(id=f"e{i}", type="Person", name=name, created_at=at, updated_at=at), pooled=True)
    for _ in range(40):
        query = _mutate(rng, rng.choice(BASES))
        for floor in (0.3, 0.6, 0.8, 0.92, 1.0):
            reached = {
                f"e{i}"
                for i, name in enumerate(names)
                if name_similarity(query, name) >= floor and not distinct_names(query, name)
            }
            assert reached <= offers._similar(query, "person", floor, gate=True), (query, floor)


def test_gated_shortlist_keeps_numbered_peers_apart_and_empty_surfaces():
    from selfgraph.resolution import _Offers

    at = utc(2024)
    offers = _Offers(lru_cache(maxsize=None)(_ops.entity_type_key))
    for i in range(60):
        offers.add(Entity(id=f"e{i}", type="Person", name=f"Employee {i}", created_at=at, updated_at=at), pooled=True)
    offers.add(Entity(id="eempty", type="Person", name="Real", aliases=[""], created_at=at, updated_at=at), pooled=True)
    assert offers._similar("Employee 7", "person", 0.92, gate=True) == {"e7"}
    assert offers._similar("", "person", 0.8, gate=True) == {"eempty"}


def _word(i: int) -> str:
    """Spell a deterministic made-up word from an index.

    @param i (int): the index.
    @return (str): the capitalized word.
    """
    return "".join(SYLLABLES[(i >> shift) % 16] for shift in (0, 4, 8)).capitalize()


def _mutate(rng: random.Random, base: str) -> str:
    """Make a noisy variant of a name by random deletions, insertions, substitutions, and casing.

    @param rng (random.Random): the seeded generator.
    @param base (str): the name to vary.
    @return (str): the variant, never empty.
    """
    chars = list(base)
    for _ in range(rng.randint(0, 5)):
        op = rng.random()
        if op < 0.3 and chars:
            chars.pop(rng.randrange(len(chars)))
        elif op < 0.6 or not chars:
            chars.insert(rng.randrange(len(chars) + 1), rng.choice("abcdeéiknorsß -+#0123456789"))
        else:
            chars[rng.randrange(len(chars))] = rng.choice("aeiouKß")
    name = "".join(chars).strip() or "x"
    return name.upper() if rng.random() < 0.2 else name
