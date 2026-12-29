import sys
from types import SimpleNamespace

import pytest
from helpers import run

from selfgraph import StoreError, ValidationError
from selfgraph.ids import canonical_entity_id
from selfgraph.stores.pg_hydradb import PgHydraDBStore, _id_key, _kind_type, _reloading, _row_key, _Table

URI = "postgresql://reader:secret@127.0.0.1:1/app"


def test_the_constructor_checks_the_uri_scheme_and_the_graph_as_connect_does():
    with pytest.raises(ValidationError, match="the 'postgres' store expects a postgresql:// URI") as exc:
        PgHydraDBStore("http://h/db", graph="g")
    assert (exc.value.code, exc.value.field) == ("invalid_setting", "uri")
    with pytest.raises(ValidationError, match="^PgHydraDBStore needs a graph string, got null$") as exc:
        PgHydraDBStore("postgresql://reader:pw@h/db")
    assert exc.value.field == "graph"


def test_a_seed_limit_below_one_is_refused_with_its_field():
    for limit in (0, -1, 1.5, True, "5", None):
        with pytest.raises(ValidationError, match="seed_limit must be an integer >= 1") as caught:
            PgHydraDBStore(URI, graph="work", seed_limit=limit)
        assert caught.value.field == "seed_limit"


def test_a_pool_size_below_one_is_refused_with_its_field():
    for size in (0, -1, 1.5, True, "4"):
        with pytest.raises(ValidationError, match="pool_size must be an integer >= 1") as caught:
            PgHydraDBStore(URI, graph="work", pool_size=size)
        assert caught.value.field == "pool_size"


def test_a_statement_timeout_that_is_not_a_positive_number_of_seconds_is_refused_with_its_field():
    cases = (
        (0, "0"),
        (-5, "-5"),
        (True, "True"),
        ("10", "'10'"),
        (float("inf"), "inf"),
        (float("nan"), "nan"),
        (None, "None"),
    )
    for timeout, shown in cases:
        with pytest.raises(ValidationError) as caught:
            PgHydraDBStore(URI, graph="work", statement_timeout=timeout)
        assert (caught.value.field, str(caught.value)) == (
            "statement_timeout",
            f"statement_timeout must be a positive number of seconds, got {shown}",
        )


def test_a_connect_timeout_reaches_the_pool_and_the_error_says_how_long_it_waited(monkeypatch):
    seen = {}

    async def create_pool(uri, **options):
        seen.update(options)
        raise TimeoutError

    monkeypatch.setitem(sys.modules, "asyncpg", SimpleNamespace(create_pool=create_pool))
    with pytest.raises(StoreError) as caught:
        run(PgHydraDBStore(URI, graph="work", connect_timeout=2.5).initialize())
    assert seen["timeout"] == 2.5
    assert (caught.value.code, str(caught.value)) == (
        "store_unreachable",
        "cannot reach Postgres at 'postgresql://***@127.0.0.1:1/app': no answer in 2.5 seconds",
    )
    with pytest.raises(ValidationError) as caught:
        PgHydraDBStore(URI, graph="work", connect_timeout=0)
    assert caught.value.field == "connect_timeout"


def test_a_statement_timeout_past_the_postgres_cap_is_clamped_to_it():
    timeouts = (0.0001, 2.5, 3e6, 1e306)
    stored = [PgHydraDBStore(URI, graph="work", statement_timeout=t)._timeout_ms for t in timeouts]
    assert stored == ["1", "2500", "2147483647", "2147483647"]


def test_a_text_key_the_sdk_would_change_is_escaped_in_its_id_and_read_back():
    for key in ("ACME Corp", "acme corp", "100%", " pad ", "Chloé", "é", "a\tb", "日本"):
        text = _id_key(key)
        assert canonical_entity_id(f"company:{text}") == f"company:{text}"
        assert _row_key(text) == key
    assert [_id_key(k) for k in ("acme", "sku-12", "日本", "ACME Corp")] == [
        "acme",
        "sku-12",
        "日本",
        "%41%43%4d%45%20%43orp",
    ]
    assert [_row_key(t) for t in ("%61cme", "%zz", "%ff", "100%")] == [None, None, None, None]


def test_an_id_with_no_colon_names_no_row():
    store = PgHydraDBStore(URI, graph="work")
    company = _Table("company", "company", '"s"."companies"', "Company", '"slug"', "text")
    assert store._keys({"company": company}, ["company", "company:", "company:acme"]) == {"company": ["", "acme"]}


def test_seed_candidates_reads_an_arabic_word_once_with_and_without_the_article(monkeypatch):
    store, asked = PgHydraDBStore(URI, graph="work"), []

    async def named(ns, patterns):
        asked.extend(patterns)
        return []

    monkeypatch.setattr(store, "_named", named)
    words = [f"\u0645\u062f\u0631{chr(c)}" for c in range(0x628, 0x634)]
    prefixes = ("", "\u0627\u0644", "\u0628\u0627\u0644", "\u0648\u0627\u0644", "\u0644\u0644")
    run(store.seed_candidates("default", [p + w for p in prefixes for w in words]))
    assert asked == [f"%{w}%" for w in words]


def test_a_kind_that_gives_no_type_or_a_reserved_one_gives_none():
    assert [_kind_type(k) for k in ("works at", "prefers", "has_profile", "---")] == ["WORKS_AT", None, None, None]


def test_a_missing_table_after_connect_says_the_graph_changed():
    store = PgHydraDBStore(URI, graph="work")
    gone = type("UndefinedTable", (Exception,), {"sqlstate": "42P01"})('relation "s.companies" does not exist')
    assert "pg_hydradb is not installed" in str(store._error(gone))
    store._ready = True
    changed = store._error(gone)
    assert changed.code == "graph_unavailable"
    assert str(changed) == (
        "pg_hydradb graph 'work' changed after the store read its registration "
        '(relation "s.companies" does not exist); reconnect the store'
    )
    assert store._changed
    run(store.close())


def test_a_retried_read_gets_its_iterator_inputs_again():
    calls = []

    async def read(store, ns, terms, *, any_of=None):
        got = (list(terms), list(any_of["id"]))
        calls.append(got)
        if len(calls) == 1:
            store._changed = True
            raise StoreError("relation does not exist")
        return got

    store = PgHydraDBStore(URI, graph="work")

    async def reload():
        store._changed = False

    store._reload = reload
    wrapped = _reloading(read)
    result = run(wrapped(store, "ns", iter(["acme"]), any_of={"id": iter(["company:acme"])}))
    assert result == (["acme"], ["company:acme"])
    assert calls == [(["acme"], ["company:acme"]), (["acme"], ["company:acme"])]


def test_a_read_that_fails_during_a_reload_joins_it_and_tries_again():
    calls = []

    async def read(store, ns):
        calls.append(ns)
        if len(calls) == 1:
            store._loading = True
            raise StoreError("relation does not exist")
        return "rows"

    store = PgHydraDBStore(URI, graph="work")

    async def reload():
        store._loading = False

    store._reload = reload
    assert run(_reloading(read)(store, "ns")) == "rows"
    assert calls == ["ns", "ns"]


class _Catalog:
    VERTICES = [
        {
            "label": "company",
            "relname": "companies",
            "key": "slug",
            "key_type": "text",
            "text_columns": ["slug", "name"],
        },
        {"label": "odd", "relname": 'Odd "T"', "key": "id", "key_type": "bigint", "text_columns": ['say "hi"']},
        {"label": "person", "relname": "people", "key": "id", "key_type": "bigint", "text_columns": ["full_name"]},
        {"label": "project", "relname": "projects", "key": "id", "key_type": "uuid", "text_columns": []},
    ]

    async def fetch(self, query, *args):
        if "FROM hydradb.graphs" in query:
            return [{"needs_refresh": None}]
        if "gin_trgm_ops" in query:
            indexed = {"company": ["slug", "name"], "person": ["id"]}
            return [{"nspname": "s", "trigram_columns": indexed.get(r["label"], []), **r} for r in self.VERTICES]
        if "graph_vertex_tables" in query:
            return [{"nspname": "s", "readable": True, **r} for r in self.VERTICES]
        return []

    async def close(self):
        pass


def test_readiness_lints_each_display_column_without_a_trigram_index_with_the_index_to_create():
    from selfgraph import SelfGraph

    store = PgHydraDBStore(URI, graph="work")
    store._pool = _Catalog()
    run(store._load_registry())
    store._ready = True
    ready = run(SelfGraph(store).readiness())
    assert (ready.ready, ready.reachable, ready.counts) == (True, True, None)
    assert [issue.model_dump() for issue in ready.lint] == [
        {
            "code": "missing_trgm_index",
            "severity": "info",
            "count": 2,
            "sample": [
                'CREATE INDEX "Odd ""T""_say ""hi""_trgm" ON "s"."Odd ""T""" USING gin ("say ""hi""" gin_trgm_ops);',
                'CREATE INDEX "people_full_name_trgm" ON "s"."people" USING gin ("full_name" gin_trgm_ops);',
            ],
        }
    ]
    run(store.close())


def test_a_table_name_two_schemas_share_is_a_synonym_only_with_its_schema():
    catalog = _Catalog()
    catalog.VERTICES = [
        {"label": "employee", "nspname": "hr", "relname": "people", "key": "id", "key_type": "bigint"},
        {"label": "customer", "nspname": "sales", "relname": "people", "key": "id", "key_type": "bigint"},
        {"label": "project", "relname": "projects", "key": "id", "key_type": "uuid"},
        {"label": "x", "nspname": "public", "relname": "hr_people", "key": "id", "key_type": "bigint"},
    ]
    for row in catalog.VERTICES:
        row["text_columns"] = []
    store = PgHydraDBStore(URI, graph="work")
    store._pool = catalog
    run(store._load_registry())
    store._ready = True
    schema = run(store.draft_schema())
    assert [(e.name, e.synonyms) for e in schema.entities] == [
        ("Employee", ["employee", "hr people"]),
        ("Customer", ["customer", "sales people"]),
        ("Project", ["project", "projects"]),
        ("X", ["x", "public hr people"]),
    ]
    run(store.close())
