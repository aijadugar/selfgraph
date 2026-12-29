from helpers import fresh_graph, run

from selfgraph import SelfGraph, _ops
from selfgraph.errors import unsupported_read
from selfgraph.retrieval import mark_partial

FACTS = {
    "entities": [
        {"type": "Person", "name": "Ann"},
        {"type": "Company", "name": "Acme"},
        {"type": "Company", "name": "Acme Labs"},
    ],
    "relations": [{"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}],
}


class _Hooked:
    def __init__(self, store, candidates=None, partial=False):
        self._store, self._candidates, self._partial, self.asked = store, candidates, partial, []

    def __getattr__(self, name):
        return getattr(self._store, name)

    async def seed_candidates(self, ns, terms):
        self.asked.append(sorted(terms))
        return [await self._store.get_node(ns, "Entity", eid) for eid in self._candidates]

    async def match_edges(self, ns, **kwargs):
        if self._partial:
            mark_partial()
        return await self._store.match_edges(ns, **kwargs)


def _graph(**hooks):
    base = fresh_graph("hooks")
    run(base.insert.facts(FACTS))
    store = _Hooked(base.store, **hooks)
    return SelfGraph(store, namespace=base.namespace), store


def test_a_store_with_seed_candidates_seeds_only_from_them():
    g, store = _graph(candidates=["company:acme-labs"])
    result = run(g.retrieve("who works at Acme"))
    assert [s.id for s in result.seeds] == ["company:acme-labs"]
    assert store.asked == [["acme", "works"]]
    assert run(g.retrieve("nobody here")).reason == "no_seeds_matched"


def test_seed_candidates_get_accented_query_words_as_written_too():
    g, store = _graph(candidates=[])
    run(g.retrieve("José Müller"))
    run(g.retrieve("Jose Muller"))
    assert store.asked == [["jose", "josé", "muller", "müller"], ["jose", "muller"]]


def test_a_read_a_store_cut_short_marks_each_walk_result_truncated():
    g, _ = _graph(partial=True)
    retrieved = run(g.retrieve(entity_ids=["person:ann"]))
    assert retrieved.truncated and retrieved.model_dump()["truncated"] is True
    assert run(g.neighbors("person:ann")).truncated
    path = run(g.find_path("person:ann", "company:acme"))
    assert path.found and path.truncated


def test_a_complete_read_leaves_truncated_out_of_the_retrieve_and_path_output():
    g, _ = _graph(candidates=["person:ann"])
    assert "truncated" not in run(g.retrieve("Ann")).model_dump()
    assert "truncated" not in run(g.find_path("person:ann", "company:acme")).model_dump()
    assert run(g.neighbors("person:ann")).truncated is False


class _CutHub(_Hooked):
    async def match_edges(self, ns, **kwargs):
        rows = await self._store.match_edges(ns, **kwargs)
        if "company:acme" in (kwargs.get("to_in") or ()):
            mark_partial()
            return [r for r in rows if r["from_id"] != "person:bob"]
        return rows


def test_find_path_holds_when_a_cut_read_lets_the_searches_meet_early():
    base = fresh_graph("hooks")
    people = ["ann", "bob", "carl", "dave"]
    run(
        base.insert.facts(
            {
                "entities": [{"type": "Company", "name": "Acme"}, *({"type": "Person", "name": p} for p in people)],
                "relations": [
                    {"from_entity": f"person:{p}", "type": "WORKS_AT", "to_entity": "company:acme"} for p in people
                ],
            }
        )
    )
    g = SelfGraph(_CutHub(base.store), namespace=base.namespace)
    path = run(g.find_path("person:ann", "person:bob"))
    assert path.found and path.truncated
    assert [(s.direction, s.entity.id) for s in path.steps] == [("out", "company:acme"), ("in", "person:bob")]


class _NoScans(_Hooked):
    iter_nodes = iter_edges = None

    async def match_nodes(self, ns, label, **kwargs):
        if "any_of" not in kwargs:
            raise unsupported_read("list every entity")
        return await self._store.match_nodes(ns, label, **kwargs)


def test_readiness_reports_a_store_that_refuses_full_scans_as_reachable():
    base = fresh_graph("hooks")
    ready = run(SelfGraph(_NoScans(base.store), namespace=base.namespace).readiness())
    assert (ready.ready, ready.reachable, ready.counts) == (True, True, None)
    assert ready.tiers == base.tiers
    assert ready.error.startswith("the postgres store cannot list every entity")


class _Paged(_Hooked):
    iter_nodes = iter_edges = None

    def __init__(self, store):
        super().__init__(store)
        self.skips = []

    async def match_nodes(self, ns, label, **kwargs):
        self.skips.append((label, kwargs.get("skip", 0)))
        return await self._store.match_nodes(ns, label, **kwargs)

    async def match_edges(self, ns, **kwargs):
        self.skips.append((kwargs["from_label"], kwargs.get("skip", 0)))
        return await self._store.match_edges(ns, **kwargs)


def test_readiness_and_an_orphan_prune_resume_each_page_after_the_last_id_instead_of_skipping_rows():
    base = fresh_graph("hooks")
    n = _ops._PAGE + 1
    ids = [f"{i:04}" for i in range(n)]
    run(
        base.insert.facts(
            {
                "entities": [{"type": "Service", "name": f"s{i}"} for i in ids],
                "relations": [
                    {"from_entity": f"service:s{a}", "type": "USES", "to_entity": f"service:s{b}"}
                    for a, b in zip(ids, ids[1:] + ids[:1], strict=True)
                ],
                "decisions": [{"title": f"d{i}"} for i in ids],
            },
            source_id="doc",
        )
    )
    raw = {
        "Source": [(f"x{i}", {"id": f"x{i}", "source_id": i}) for i in ids],
        "SourceVersion": [(f"y{i}", {"id": f"y{i}", "source_id": i}) for i in ids],
        "EntityMerge": [(f"z{i}", {"id": f"z{i}", "survivor_id": i, "absorbed_id": i}) for i in ids],
    }
    for label, rows in raw.items():
        run(base.store.upsert_nodes(base.namespace, label, rows))
    store = _Paged(base.store)
    g = SelfGraph(store, namespace=base.namespace)
    ready = run(g.readiness())
    assert (ready.counts["entities"], ready.counts["relations"], ready.counts["decisions"]) == (n, n, n)
    assert ready.counts["sources"] == n + 1
    assert [i.code for i in ready.lint] == []
    assert run(g.maintenance.prune(orphaned=True, dry_run=True)).entity_ids == []
    assert [read for read in store.skips if read[1]] == []


_INDEXES = [f'CREATE INDEX "t{i}_name_trgm" ON "s"."t{i}" USING gin ("name" gin_trgm_ops);' for i in range(6, 0, -1)]


class _Unindexed(_NoScans):
    def __init__(self, store, scans):
        super().__init__(store)
        self._scans = scans

    async def missing_name_indexes(self):
        return _INDEXES

    async def match_nodes(self, ns, label, **kwargs):
        if self._scans:
            return await self._store.match_nodes(ns, label, **kwargs)
        return await super().match_nodes(ns, label, **kwargs)


def test_readiness_lints_the_name_indexes_a_store_reports_with_or_without_full_scans():
    base = fresh_graph("hooks")
    run(base.insert.facts(FACTS))
    issue = {"code": "missing_trgm_index", "severity": "info", "count": 6, "sample": sorted(_INDEXES)[:5]}
    for scans in (True, False):
        ready = run(SelfGraph(_Unindexed(base.store, scans), namespace=base.namespace).readiness())
        assert (ready.ready, ready.reachable, bool(ready.counts)) == (True, True, scans)
        assert ready.lint[-1].model_dump() == issue
        assert [i.code for i in ready.lint][:-1] == (["orphan_entity", "unsupported_fact"] if scans else [])
