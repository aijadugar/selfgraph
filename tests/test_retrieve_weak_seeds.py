import pytest
from helpers import fresh_graph, run


class Topics:
    async def embed(self, texts):
        return [[1.0, 0.0] if "outage" in t or "Quartz" in t else [0.0, 1.0] for t in texts]


def outage_graph(prefix, **kwargs):
    chain = ["Quartz", "Routekeeper", "Dockside", "Ashgrove"]
    note = {"note": "the message bus that every site shares with the rest of the company"}
    entities = [{"type": "Thing", "name": n} for n in (*chain, "Tidyverse", "Dplyr", "Berth", "Crane")]
    entities += [{"type": "Thing", "name": n, "properties": note} for n in ("Harbor", "R")]
    needs = [("Routekeeper", "Quartz"), ("Dockside", "Routekeeper"), ("Ashgrove", "Dockside")]
    needs += [("Tidyverse", "R"), ("Dplyr", "Tidyverse"), ("Berth", "Harbor"), ("Crane", "Berth")]
    relations = [
        {"from_entity": f"thing:{a.lower()}", "type": "NEEDS", "to_entity": f"thing:{b.lower()}"} for a, b in needs
    ]
    for i in range(8):
        entities.append({"type": "Thing", "name": f"Report {i} of an outage"})
        for j in range(3):
            entities.append({"type": "Thing", "name": f"Item {i} {j}"})
            relations.append(
                {"from_entity": f"thing:report-{i}-of-an-outage", "type": "LISTS", "to_entity": f"thing:item-{i}-{j}"}
            )
    g = fresh_graph(prefix, **kwargs)
    run(g.insert.facts({"entities": entities, "relations": relations}))
    return g


def collected(g, query, **options):
    return {e.id for e in run(g.retrieve(query, **options)).subgraph.entities}


def test_weak_seeds_do_not_take_the_room_of_what_the_named_entity_reaches():
    g = outage_graph("weak-room")
    result = run(g.retrieve("Quartz outage", max_nodes=20))
    assert "thing:ashgrove" in {e.id for e in result.subgraph.entities}
    assert [s.id for s in result.seeds][:2] == ["thing:quartz", "thing:report-0-of-an-outage"]
    assert len(result.seeds) == 9
    assert "thing:report-0-of-an-outage" in {e.id for e in result.subgraph.entities}
    assert "thing:ashgrove" not in collected(g, "outage", max_nodes=12)
    ranked = collected(g, "Quartz outage", max_nodes=20, strategy="ppr")
    assert {"thing:ashgrove", "thing:report-0-of-an-outage"} <= ranked


def test_the_context_budget_reaches_the_named_entity_before_weak_seeds():
    g = outage_graph("weak-budget")
    lines = run(g.retrieve("Quartz outage", budget_tokens=60)).context.splitlines()
    assert [line.split(" | ")[1] for line in lines[:3]] == [
        "Routekeeper -[NEEDS]-> Quartz",
        "Dockside -[NEEDS]-> Routekeeper",
        "Ashgrove -[NEEDS]-> Dockside",
    ]


@pytest.mark.parametrize("strategy", ["bfs", "dfs", "ppr"])
def test_every_fact_the_named_entity_reaches_comes_before_those_only_weak_seeds_reach(strategy):
    g = outage_graph("weak-records")
    report = "thing:report-1-of-an-outage"
    backup = {"key": "backup", "value_entity": "thing:dockside", "stance": "preference"}
    run(
        g.insert.facts(
            {
                "relations": [{"from_entity": report, "type": "CITES", "to_entity": "thing:ashgrove"}],
                "preferences": [{"subject_entity": s, **backup} for s in ("thing:quartz", report)],
                "decisions": [
                    {"title": "Keep one bus", "actor_entity": "thing:quartz"},
                    {"title": "File the outage", "actor_entity": report},
                ],
            }
        )
    )
    small = run(g.retrieve("Quartz outage", strategy=strategy, budget_tokens=120)).context
    assert "Quartz prefers Dockside" in small and "Decision: Keep one bus" in small
    records = run(g.retrieve("Quartz outage", strategy=strategy)).context_records
    weak = ["outage" in r.text for r in records if r.kind != "entity"]
    assert sum(weak) == 8 * 3 + 3
    assert weak == sorted(weak)


def test_every_named_entity_is_walked_before_weak_seeds():
    g = outage_graph("weak-named")
    query = "Is the Quartz outage hitting Harbor or R?"
    scores = {s.id: s.score for s in run(g.retrieve(query)).seeds}
    assert scores["thing:harbor"] < scores["thing:quartz"] and scores["thing:r"] < scores["thing:quartz"]
    found = collected(g, query, max_nodes=10)
    assert {"thing:ashgrove", "thing:crane", "thing:dplyr"} <= found


def test_embedding_seeds_are_all_walked_together():
    g = outage_graph("weak-embeddings", embedder=Topics())
    query = "Quartz outage"
    lexical = run(g.retrieve(query, budget_tokens=60)).context
    assert "Dockside -[NEEDS]-> Routekeeper" in lexical
    assert "Dockside -[NEEDS]-> Routekeeper" not in run(g.retrieve(query, budget_tokens=60, seeds="embeddings")).context


@pytest.mark.parametrize("strategy", ["bfs", "dfs", "ppr"])
def test_seeds_matched_only_on_their_type_come_last_when_another_seed_matches_on_more(strategy):
    g = fresh_graph("weak-type")
    names = ["chargeCard", "parseDate", "renderPage", "sendMail"]
    entities = [{"type": "Function", "name": n} for n in names]
    entities += [{"type": "Gateway", "name": n} for n in ("Alpha", "Beta", "Gamma")]
    calls = {
        "function:chargecard": "gateway:alpha",
        "gateway:alpha": "gateway:beta",
        "function:parsedate": "gateway:gamma",
    }
    relations = [{"from_entity": a, "type": "CALLS", "to_entity": b} for a, b in calls.items()]
    run(g.insert.facts({"entities": entities, "relations": relations}))

    def read(query):
        result = run(g.retrieve(query, strategy=strategy))
        lines = [r.text for r in result.context_records if r.kind == "relation"]
        return {s.id for s in result.seeds}, ["parseDate" in line for line in lines]

    everything = {f"function:{n.lower()}" for n in names}
    assert read("which function charges a card") == (everything, [False, False, True])
    seeds, order = read("list the functions")
    assert seeds == everything
    assert order[2] is False


def test_only_a_seed_matched_on_its_own_type_moves_behind_one_matched_on_its_name():
    def first(query, entities, links, **options):
        g = fresh_graph("weak-own-type")
        facts = [{"type": t, "name": n} for t, n in entities]
        relations = [{"from_entity": a, "type": "CALLS", "to_entity": f"gateway:{b}"} for a, b in links]
        run(g.insert.facts({"entities": facts, "relations": relations}))
        records = run(g.retrieve(query, **options)).context_records
        return next(r.text for r in records if r.kind == "relation")

    gateways = [("Gateway", n) for n in ("alpha", "beta", "gamma")]
    typed = [("Function", "a"), ("Service", "charge engine for many regions and tenants"), *gateways]
    links = [("function:a", "alpha"), ("service:charge-engine-for-many-regions-and-tenants", "beta")]
    answer = "charge engine for many regions and tenants -[CALLS]-> beta"
    assert first("which function charges cards", typed, links) == answer

    spelled = [("Command", "find"), ("Module", "billing"), *gateways]
    links = [("command:find", "alpha"), ("module:billing", "beta")]
    query = "what does the find command call in billing"
    assert first(query, spelled, links, max_nodes=3) == "find -[CALLS]-> alpha"

    inside = [("Policy", "audit rules"), ("App", "log shipper"), ("Catalog", "products"), *gateways]
    links = [("app:log-shipper", "alpha"), ("policy:audit-rules", "beta")]
    assert first("where does the audit log go", inside, links, max_nodes=4) == "log shipper -[CALLS]-> alpha"

    queues = [("Service", "queue"), *(("Queue", n) for n in ("jobs", "mail", "video")), *gateways]
    queues += [("Module", "billing retry worker"), ("Module", "billing dashboard")]
    links = [("service:queue", "alpha"), ("module:billing-dashboard", "beta"), ("module:billing-retry-worker", "gamma")]
    g = fresh_graph("weak-spelled-type")
    relations = [{"from_entity": a, "type": "CALLS", "to_entity": f"gateway:{b}"} for a, b in links]
    run(g.insert.facts({"entities": [{"type": t, "name": n} for t, n in queues], "relations": relations}))
    context = run(g.retrieve("is queue used for billing retry", budget_tokens=36)).context
    assert "queue -[CALLS]-> alpha" in context and "dashboard" not in context


def test_the_line_of_a_best_scoring_seed_matched_only_on_its_type_does_not_lead_the_context():
    g = fresh_graph("weak-lead")
    names = [f"Charge engine {n} for many regions and tenants" for n in ("North", "South", "East", "West")]
    entities = [{"type": "Function", "name": "zed", "aliases": ["zed helper"]}, {"type": "Gateway", "name": "Alpha"}]
    entities += [{"type": "Service", "name": n} for n in names]
    relations = [
        {"from_entity": f"service:{n.lower().replace(' ', '-')}", "type": "CALLS", "to_entity": "gateway:alpha"}
        for n in names
    ]
    run(g.insert.facts({"entities": entities, "relations": relations}))
    result = run(g.retrieve("which function charges a card"))
    assert result.seeds[0].id == "function:zed"
    kinds = [r.kind for r in result.context_records]
    assert kinds[:4] == ["relation"] * 4
    assert "zed helper" in result.context
