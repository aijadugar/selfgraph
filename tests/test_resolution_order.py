import itertools
import time

from helpers import extracting_llm, fresh_graph, run

from selfgraph import entity_id

CHAIN = ["Micrsft", "Microsft", "Mikrosft"]


def _clusters(g) -> list[list[str]]:
    """Group the chain names by the entity whose name or aliases hold them.

    @param g (SelfGraph): the graph.
    @return (list[list[str]]): the sorted groups of chain names.
    """
    groups = [sorted({e.name, *e.aliases} & set(CHAIN)) for e in run(g.entities.list(limit=100)).items]
    return sorted(group for group in groups if group)


def test_931_fuzzy_clusters_do_not_depend_on_insert_order():
    seen = set()
    for order in itertools.permutations(CHAIN):
        g = fresh_graph("order", resolver="fuzzy")
        for name in order:
            run(g.insert.facts({"entities": [{"type": "Company", "name": name}]}))
        seen.add(repr(_clusters(g)))
        batched = fresh_graph("order", resolver="fuzzy")
        run(batched.insert.facts({"entities": [{"type": "Company", "name": name} for name in order]}))
        seen.add(repr(_clusters(batched)))
    assert seen == {repr([sorted(CHAIN)])}


def test_931_bridging_merge_is_recorded_and_reversible():
    schema = {"entities": [{"name": "Company", "properties": [{"name": "hq", "type": "string", "required": True}]}]}
    llm = extracting_llm([("Company", "Microsft")])
    g = fresh_graph("order", resolver="fuzzy", schema=schema, schema_mode="strict", llm=llm)
    run(g.insert.facts({"entities": [{"type": "Company", "name": n} for n in CHAIN[::2]]}, schema_mode="off"))
    dropped = run(g.insert.text("Microsft is a company.", source_id="t"))
    assert ([w.code for w in dropped.warnings], dropped.entities, _clusters(g)) == (
        ["dropped_off_schema"],
        [],
        [["Micrsft"], ["Mikrosft"]],
    )
    result = run(g.insert.facts({"entities": [{"type": "Company", "name": "Microsft"}]}, schema_mode="off"))
    assert [e.id for e in result.entities] == ["company:micrsft"]
    bridge = result.merges[-1]
    assert (bridge.survivor_id, bridge.absorbed_id, bridge.reason) == (
        "company:micrsft",
        "company:mikrosft",
        "similarity",
    )
    run(g.entities.unmerge(bridge.id))
    assert _clusters(g) == [["Microsft", "Micrsft"], ["Mikrosft"]]


def test_931_bridges_merge_each_pair_as_it_joins():
    g = fresh_graph("order", resolver="fuzzy")
    seed = [
        {"type": "Company", "name": "Microsft", "external_ids": {"duns": "1"}},
        {"type": "Company", "name": "Micrsft"},
        {"type": "Company", "name": "Mikrosft", "external_ids": {"duns": "2"}},
    ]
    run(g.insert.facts({"entities": seed}, resolver="exact"))
    entities = [
        {"type": "Company", "name": "Zeta One", "aliases": ["Micrsft"]},
        {"type": "Company", "name": "Quux Two", "aliases": ["Mikrosft"]},
    ]
    result = run(g.insert.facts({"entities": entities}, source_id="s1"))
    bridge = result.merges[-1]
    assert [(m.absorbed_id, m.survivor_id) for m in result.merges] == [
        ("company:zeta-one", "company:microsft"),
        ("company:quux-two", "company:mikrosft"),
        ("company:micrsft", "company:microsft"),
    ]
    assert (bridge.reason, bridge.confidence, bridge.source_id) == ("alias", 0.95, "s1")
    assert {w.source_id for w in result.warnings} == {"s1"}
    assert _clusters(g) == [["Microsft", "Micrsft"], ["Mikrosft"]]


def test_bridging_merge_reports_opposite_stances_it_left_current():
    left = {}
    for mode in ("off", "warn", "supersede"):
        g = fresh_graph("order", resolver="fuzzy", contradiction=mode)
        seed = [{"type": "Company", "name": name} for name in CHAIN[::2]] + [{"type": "Database", "name": "HydraDB"}]
        run(g.insert.facts({"entities": seed}))
        for company, stance in (("micrsft", "preference"), ("mikrosft", "disinterest")):
            run(g.preferences.create(f"company:{company}", "database", "database:hydradb", stance=stance))
        result = run(g.insert.facts({"entities": [{"type": "Company", "name": "Microsft"}]}, source_id="s1"))
        assert len(run(g.preferences.list("company:micrsft")).items) == 2
        left[mode] = [w.source_id for w in result.warnings if w.code == "contradiction"]
    assert left == {"off": [], "warn": ["s1"], "supersede": ["s1"]}


def test_chained_bridging_merges_warn_only_about_preferences_that_are_left():
    g = fresh_graph("order", resolver="fuzzy")
    seed = [{"type": "Company", "name": name} for name in ("Alpha", "Bravo", "Charlie")]
    run(g.insert.facts({"entities": [*seed, {"type": "Database", "name": "HydraDB"}]}, resolver="exact"))
    for company, stance in (("bravo", "preference"), ("charlie", "disinterest")):
        run(g.preferences.create(f"company:{company}", "database", "database:hydradb", stance=stance))
    joiners = [("Yankee", ["Bravo", "Charlie"]), ("Zulu", ["Alpha", "Bravo"])]
    entities = [{"type": "Company", "name": name, "aliases": aliases} for name, aliases in joiners]
    result = run(g.insert.facts({"entities": entities}))
    assert [m.absorbed_id for m in result.merges[2:]] == ["company:charlie", "company:bravo"]
    first, second = (p.id for p in result.preferences)
    assert {p.id for p in run(g.preferences.list("company:alpha")).items} == {first, second}
    assert [w.message for w in result.warnings if w.code == "contradiction"] == [
        f"preference {second} contradicts current preference {first}, its opposite stance on the same value"
    ]


def test_931_dotted_corporate_suffixes_fold_like_undotted_ones():
    for dotted, plain in [
        ("Repsol S.A.", "Repsol SA"),
        ("SIEMENS A.G.", "Siemens AG"),
        ("Philips N.V.", "Philips NV"),
        ("Acme L.L.C.", "Acme LLC"),
        ("Acme L.L.C", "Acme LLC"),
        ("Repsol, S.A.", "Repsol SA"),
    ]:
        assert entity_id("Company", dotted) == entity_id("Company", plain), dotted
    assert entity_id("Company", "U.S. Steel") == "company:u-s-steel"
    for name, eid in [
        ("A.G. Edwards", "company:a-g-edwards"),
        ("S.A. Brain & Co", "company:s-a-brain"),
        ("Banco S.A. de C.V.", "company:banco-s-a-de-c-v"),
    ]:
        assert entity_id("Company", name) == eid, name
    assert entity_id("Person", "Repsol S.A.") == "person:repsol-s-a"


def test_more_legal_forms_and_inner_apostrophes_fold_into_one_id():
    for name in ("Acme SAS", "Acme Pty Ltd", "Acme KK", "Acme B.V.", "Acme AB", "Acme Oy", "Acme S.R.L.", "Acme SpA"):
        assert entity_id("Company", name) == "company:acme", name
    assert entity_id("Company", "Acme Pvt. Ltd.") == "company:acme"
    assert {entity_id("Company", n) for n in ("Acme S.p.A.", "Acme S.P.A.", "Acme SpA.")} == {"company:acme"}
    assert {entity_id("Company", n) for n in ("Day Spa", "DAY SPA", "day spa")} == {"company:day-spa"}
    assert entity_id("Company", "ACME SPA") == "company:acme-spa"
    assert entity_id("Person", "Acme SAS") == "person:acme-sas"
    assert {entity_id("Person", n) for n in ("O'Reilly", "OReilly", "O\u2019Reilly")} == {"person:oreilly"}


def test_931_dotted_suffix_scan_is_linear_in_the_dotted_run():
    started = time.monotonic()
    assert entity_id("Company", "a." * 20000 + "!") == "company:" + "-".join(["a"] * 20000) + "-bang"
    assert time.monotonic() - started < 1.0
    for name, eid in [
        ("Acmeb.S.A.", "company:acmeb"),
        ("X.Y.S.A.", "company:x-y-s-a"),
        ("Acme X.S.A.", "company:acme-x-s-a"),
    ]:
        assert entity_id("Company", name) == eid, name


def test_931_merge_keeps_the_survivors_relation_properties():
    g = fresh_graph("order", resolver="exact")
    run(g.entities.create("John Smith", "Person"))
    run(g.entities.create("J. Smith", "Person"))
    run(g.entities.create("Acme", "Company"))
    run(g.relations.create("person:john-smith", "WORKS_AT", "company:acme", properties={"role": "eng"}))
    run(g.relations.create("person:j-smith", "WORKS_AT", "company:acme", properties={"role": "intern", "since": 2020}))
    merged = run(g.entities.merge("person:john-smith", "person:j-smith"))
    assert [r.properties for r in run(g.relations.list(from_entity="person:john-smith")).items] == [
        {"role": "eng", "since": 2020}
    ]
    run(g.entities.unmerge(merged.merges[0].id))
    assert [r.properties for r in run(g.relations.list(from_entity="person:john-smith")).items] == [{"role": "eng"}]
    assert [r.properties for r in run(g.relations.list(from_entity="person:j-smith")).items] == [
        {"role": "intern", "since": 2020}
    ]
