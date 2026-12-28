from pathlib import Path

import pytest
from helpers import fresh_graph, run

from selfgraph.code._facts import assign_ids, file_facts
from selfgraph.code._model import ProjectModel, SourceFile
from selfgraph.code._parse import parse_file
from selfgraph.code._resolve import resolve

for _grammar in ("python", "typescript", "java", "go"):
    pytest.importorskip(f"tree_sitter_{_grammar}")

ENDPOINTS = Path(__file__).parent / "fixtures" / "code-endpoints"
SPRING = Path(__file__).parent / "fixtures" / "code-spring" / "Mappings.java"
EXPOSED = {
    "function:py/users.py:user endpoint:get-/users/{user_id} ",
    "function:py/users.py:user endpoint:put-/users/{user_id} ",
    "function:py/users.py:health endpoint:get-/health ",
    "function:py/items.py:read_item endpoint:get-/items/{item_id} ",
    "method:py/items.py:admin.remove endpoint:delete-/items/{item_id} ",
    "function:py/teams.py:read_team endpoint:get-/teams/{team_id} ",
    "function:py/teams.py:stats endpoint:get-/staff/stats ",
    "function:ts/server.ts:getuser endpoint:get-/users/{id} scope",
    "function:ts/orders.ts:listorders endpoint:post-/orders import",
    "file:ts/server.ts endpoint:patch-/users/{id} ",
    "method:java/accountcontroller.java:accountcontroller.get endpoint:get-/api/accounts/{id} ",
    "method:java/accountcontroller.java:accountcontroller.create endpoint:post-/api/accounts ",
    "method:java/accountcontroller.java:accountcontroller.search endpoint:get-/api/accounts/search ",
    "method:java/accountcontroller.java:accountcontroller.search endpoint:post-/api/accounts/search ",
    "function:go/main.go:health endpoint:any-/health scope",
    "method:go/main.go:server.getitem endpoint:get-/items/{id} member",
    "function:go/main.go:health endpoint:post-/orders/{id} scope",
    "function:go/main.go:health endpoint:put-/orders/{id} scope",
}
REQUESTED = {
    "function:ts/client.ts:loaduser endpoint:patch-/users/{id} [4] route",
    "function:ts/client.ts:loaduser endpoint:post-/orders [6, 7] host",
    "function:ts/client.ts:loaduser endpoint:delete-/items/{item_id} [8] route",
    "function:py/client.py:fetch_account endpoint:get-/api/accounts/{id} [6] host",
    "function:py/client.py:search endpoint:post-/api/accounts/search [10] route",
    "method:java/accountclient.java:accountclient.load endpoint:get-/api/accounts/{id} [8] host",
    "method:java/accountclient.java:accountclient.create endpoint:post-/api/accounts [12] route",
    "function:ts/quoted.ts:quoted endpoint:patch-/users/{id} [2] route",
    "function:ts/quoted.ts:quoted endpoint:delete-/items/{item_id} [3] route",
    "function:py/shapes.py:keyword endpoint:get-/api/accounts/{id} [6] route",
    "function:py/shapes.py:positional endpoint:post-/api/accounts [10] route",
    "function:py/shapes.py:keywords endpoint:post-/api/accounts/search [14] route",
    "function:py/shapes.py:mixed endpoint:patch-/users/{id} [18] host",
    "function:py/shapes.py:chosen endpoint:post-/api/accounts [22] method",
    "function:py/shapes.py:given endpoint:get-/api/accounts/{id} [26] name",
    "function:py/shapes.py:spread endpoint:post-/api/accounts [30] method",
    "function:ts/shapes.ts:called endpoint:post-/orders [3] route",
    "function:ts/shapes.ts:configured endpoint:delete-/items/{item_id} [4] route",
    "function:ts/shapes.ts:requested endpoint:patch-/users/{id} [5] host",
    "function:ts/shapes.ts:defaulted endpoint:get-/api/accounts/{id} [6] route",
    "function:ts/shapes.ts:chosen endpoint:post-/orders [7] method",
    "function:ts/shapes.ts:given endpoint:post-/orders [8] name",
    "function:ts/shapes.ts:body endpoint:post-/orders [13] route",
    "function:ts/shapes.ts:bodyconfig endpoint:patch-/users/{id} [14] route",
    "function:ts/shapes.ts:bodyspread endpoint:post-/orders [15] route",
    "function:ts/shapes.ts:opaque endpoint:get-/api/accounts/{id} [18] host",
    "function:ts/shapes.ts:opaquespread endpoint:delete-/items/{item_id} [19] host",
    "function:ts/shapes.ts:opaquebody endpoint:post-/orders [20] host",
    "function:ts/shapes.ts:calledempty endpoint:get-/api/accounts/{id} [24] route",
    "function:ts/shapes.ts:cast endpoint:get-/api/accounts/{id} [25] host",
    "function:ts/shapes.ts:castfetch endpoint:post-/orders [27] method",
}


def test_client_calls_with_a_literal_path_request_the_one_endpoint_they_match():
    g = fresh_graph("code-requests")
    run(g.code.index(str(ENDPOINTS)))

    async def collect():
        return [r async for r in g.relations.iterate(type="REQUESTS")]

    rows = run(collect())
    assert {
        f"{r.from_entity} {r.to_entity} {r.properties['lines']} {r.properties['resolution']}" for r in rows
    } == REQUESTED
    [orders] = [r for r in rows if r.from_entity.endswith(":loaduser") and r.to_entity == "endpoint:post-/orders"]
    evidence = run(g.relations.evidence(orders.id))
    quotes = sorted(e.quote for e in evidence.items)
    assert quotes == [
        'await fetch("/orders", options);',
        'await fetch("https://api.example.com/orders", { method: "POST" });',
    ]


FETCH_OPTIONS = {
    "unquoted": ('{ method: "POST" }', "endpoint:post-/orders"),
    "double": ('{ "method": "POST" }', "endpoint:post-/orders"),
    "single": ("{ 'method': 'POST' }", "endpoint:post-/orders"),
    "later": ('{ headers: {}, "method": "POST" }', "endpoint:post-/orders"),
    "template": ("{ method: `POST` }", "endpoint:post-/orders"),
    "computed": ('{ ["method"]: "POST" }', None),
    "computedtemplate": ('{ [`method`]: "POST" }', None),
    "computedname": ('{ [key]: "POST" }', None),
    "escaped": ('{ "m\\u0065thod": "POST" }', None),
    "shorthand": ("{ method }", None),
    "none": (None, "endpoint:get-/orders"),
}


@pytest.mark.parametrize("language", ["typescript", "javascript"])
def test_fetch_reads_a_quoted_method_key_and_leaves_computed_or_shorthand_keys_unknown(language):
    pytest.importorskip(f"tree_sitter_{language}")
    calls = "".join(
        f'function {name}(key, method) {{ fetch("/orders"{"" if options is None else ", " + options}); }}\n'
        for name, (options, _) in FETCH_OPTIONS.items()
    )
    text = f'app.get("/orders", list);\napp.post("/orders", create);\n{calls}'
    text += 'function remove() { fetch("/orders/7", { "method": "DELETE" }); }\napp.delete("/orders/:id", drop);\n'
    path = "a.ts" if language == "typescript" else "a.js"
    model = parse_file(SourceFile(0, path, path, language, text))
    project = ProjectModel(["/r"], ["r"], [model])
    assign_ids(project)
    requested = {
        r["from_entity"].rpartition(":")[2]: r["to_entity"]
        for r in file_facts(model, resolve(project))["relations"]
        if r["type"] == "REQUESTS"
    }
    expected = {name: to for name, (_, to) in FETCH_OPTIONS.items() if to is not None}
    assert requested == {**expected, "remove": "endpoint:delete-/orders/{id}"}


def test_routes_expose_their_handlers_through_endpoints_with_templated_paths():
    g = fresh_graph("code-endpoints")
    run(g.code.index(str(ENDPOINTS)))

    async def collect():
        exposed = g.relations.iterate(type="EXPOSES")
        return [e async for e in g.entities.iterate(type="Endpoint")], [r async for r in exposed]

    entities, rows = run(collect())
    exposed = {f"{r.from_entity} {r.to_entity} {r.properties.get('resolution', '')}" for r in rows}
    assert exposed == EXPOSED
    endpoints = {e.id: (e.name, e.properties) for e in entities}
    assert len(endpoints) == 18
    assert endpoints["endpoint:get-/users/{user_id}"] == (
        "GET /users/{user_id}",
        {"method": "GET", "path": "/users/{user_id}"},
    )
    assert endpoints["endpoint:any-/health"] == ("ANY /health", {"method": "ANY", "path": "/health"})
    assert not [
        eid for eid in endpoints if any(word in eid for word in ("dynamic", "hidden", "cached", "prefix", "/x"))
    ]


def test_route_evidence_quotes_the_registration_line_and_slices_back_out_of_the_text():
    text = "s = '\U0001f600'\n\nclass Api:\n    @app.route('/café/<name>', methods=('POST',))  \n    def post(self):\n        pass\n"
    model = parse_file(SourceFile(0, "api.py", "api.py", "python", text))
    project = ProjectModel(["/r"], ["r"], [model])
    assign_ids(project)
    facts = file_facts(model, resolve(project))
    [exposes] = [r for r in facts["relations"] if r["type"] == "EXPOSES"]
    assert (exposes["from_entity"], exposes["to_entity"]) == ("method:api.py:api.post", "endpoint:post-/café/{name}")
    [evidence] = exposes["evidence"]
    assert evidence["quote"] == "@app.route('/café/<name>', methods=('POST',))"
    assert text[evidence["start_offset"] : evidence["end_offset"]] == evidence["quote"]
    assert exposes["properties"] == {"lines": [4]}


ROUTERS = """from fastapi import APIRouter
import flask

plain = APIRouter()
router = APIRouter(prefix="/users", tags=["users"])


@router.get("/{id}")
def one(id): ...


@router.get("")
def many(): ...


@plain.get("/health")
def health(): ...


admin = flask.Blueprint("admin", __name__, url_prefix="/admin/")


@admin.route("/stats", methods=["GET", "POST"])
def stats(): ...


dynamic = APIRouter(prefix=BASE)


@dynamic.get("/dropped")
def dropped(): ...


def build():
    router = APIRouter(prefix=None)

    @router.put("/inner")
    def inner(): ...


@router.delete("/{id}")
def remove(id): ...


def register(router):
    @router.patch("/given")
    def given(): ...


router = make_router()


@router.post("/later")
def later(): ...


spread = APIRouter(**OPTIONS)
listed = APIRouter(*ARGUMENTS)
known = APIRouter(prefix="/known", **OPTIONS)
shared = APIRouter(prefix="/public")


@spread.get("/spread")
def spread_out(): ...


@listed.get("/listed")
def listed_out(): ...


@known.get("/a")
def known_in(): ...


class Api:
    shared = APIRouter(prefix="/private")

    @shared.get("/body")
    def body(self): ...

    def register(self):
        @shared.get("/status")
        def status(): ...
"""


def test_a_literal_prefix_on_the_router_is_part_of_its_routes_paths():
    model = parse_file(SourceFile(0, "r.py", "r.py", "python", ROUTERS))
    assert [(r.method, r.path) for r in model.routes] == [
        ("GET", "/users/{id}"),
        ("GET", "/users"),
        ("GET", "/health"),
        ("GET", "/admin/stats"),
        ("POST", "/admin/stats"),
        ("PUT", "/inner"),
        ("DELETE", "/users/{id}"),
        ("PATCH", "/given"),
        ("POST", "/later"),
        ("GET", "/known/a"),
        ("GET", "/private/body"),
        ("GET", "/public/status"),
    ]


SHADOWED = """from fastapi import APIRouter
router = APIRouter(prefix="/admin")


def looped():
    for router in [APIRouter()]:
        @router.get("/loop")
        def one(): ...


def entered():
    with make() as router:
        @router.get("/with")
        def two(): ...


def imported():
    from .api import router

    @router.get("/import")
    def three(): ...


def aliased():
    from .api import api as router

    @router.get("/alias")
    def four(): ...


def plain():
    import router

    @router.get("/plain")
    def five(): ...


def dotted():
    import router.api

    @router.get("/dotted")
    def six(): ...


@router.get("/kept")
def seven(): ...
"""


def test_a_loop_variable_a_with_target_and_a_local_import_shadow_the_router_prefix():
    model = parse_file(SourceFile(0, "r.py", "r.py", "python", SHADOWED))
    assert [(r.method, r.path) for r in model.routes] == [
        ("GET", "/loop"),
        ("GET", "/with"),
        ("GET", "/import"),
        ("GET", "/alias"),
        ("GET", "/plain"),
        ("GET", "/dotted"),
        ("GET", "/admin/kept"),
    ]


def test_express_routes_accept_static_template_paths_only():
    text = (
        'import express, { Router } from "express";\n'
        "const api = Router();\n"
        "app.get(`/tpl`, show);\n"
        "api.post(`/items/:id`, save);\n"
        "router.get(`/users/${id}`, show);\n"
        'app.get("/plain", show);\n'
    )
    model = parse_file(SourceFile(0, "r.ts", "r.ts", "typescript", text))
    assert [(r.method, r.path, r.handler) for r in model.routes] == [
        ("GET", "/tpl", "show"),
        ("POST", "/items/{id}", "save"),
        ("GET", "/plain", "show"),
    ]


def test_express_routes_register_on_any_receiver_the_file_binds_to_an_app_or_router():
    text = (
        'import express, { Router } from "express";\n'
        'const ex = require("express");\n'
        "const server = express();\nconst api = express.Router();\nconst admin = Router();\nconst r = ex();\n"
        "const db = makeDb();\nfunction h(req, res) {}\n"
        'server.get("/a", h);\napi.post("/b", h);\nadmin.delete("/c", h);\nr.patch("/d", h);\n'
        'router.put("/e", h);\ndb.get("/f", h);\n'
    )
    model = parse_file(SourceFile(0, "r.ts", "r.ts", "typescript", text))
    assert [(r.method, r.path) for r in model.routes] == [
        ("GET", "/a"),
        ("POST", "/b"),
        ("DELETE", "/c"),
        ("PATCH", "/d"),
        ("PUT", "/e"),
    ]


def test_path_parameters_written_with_a_pattern_become_slots_that_client_calls_reach():
    sources = {
        "Items.java": (
            "java",
            '@RestController\nclass Items {\n  @GetMapping("/items/{id:[0-9]+}")\n  String get(String id) { return ""; }\n}\n',
        ),
        "main.go": (
            "go",
            'package main\n\nfunc main() {\n\tr.HandleFunc("/orders/{id:[0-9]+}", h).Methods("PUT")\n}\n',
        ),
        "users.py": (
            "python",
            '@app.get("/users/{user_id:int}")\ndef user(user_id: int):\n    return {}\n\n\n'
            '@app.get("/files/{file_path:path}")\ndef read(file_path: str):\n    return {}\n',
        ),
        "client.ts": (
            "typescript",
            'export async function load() {\n  await fetch("/items/42");\n'
            '  await fetch("/orders/7", { method: "PUT" });\n  await fetch("/users/3");\n}\n',
        ),
    }
    models = [parse_file(SourceFile(0, path, path, language, text)) for path, (language, text) in sources.items()]
    assert sorted(r.path for m in models for r in m.routes) == [
        "/files/{file_path}",
        "/items/{id}",
        "/orders/{id}",
        "/users/{user_id}",
    ]
    project = ProjectModel(["/r"], ["r"], models)
    assign_ids(project)
    resolved = resolve(project)
    client = file_facts(models[-1], resolved)["relations"]
    assert sorted(r["to_entity"] for r in client if r["type"] == "REQUESTS") == [
        "endpoint:get-/items/{id}",
        "endpoint:get-/users/{user_id}",
        "endpoint:put-/orders/{id}",
    ]


def test_go_routes_read_net_http_method_constants_chained_in_methods():
    text = (
        'package main\n\nimport (\n\t"net/http"\n\n\t"github.com/gorilla/mux"\n)\n\n'
        "func h(w http.ResponseWriter, r *http.Request) {}\n\nfunc main() {\n\tr := mux.NewRouter()\n"
        '\tr.HandleFunc("/a", h).Methods(http.MethodGet)\n'
        '\tr.HandleFunc("/b", h).Methods(http.MethodPost, http.MethodPut)\n'
        '\tr.HandleFunc("/c", h).Methods("DELETE")\n'
        '\tr.HandleFunc("/d", h).Methods(http.MethodFetch)\n}\n'
    )
    model = parse_file(SourceFile(0, "main.go", "main.go", "go", text))
    assert [(r.method, r.path) for r in model.routes] == [
        ("GET", "/a"),
        ("POST", "/b"),
        ("PUT", "/b"),
        ("DELETE", "/c"),
    ]


def test_spring_comments_before_a_path_array_keep_their_routes():
    java = """package demo;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping(/* prefix */ {"/api", "/v1"})
class Api {
  @GetMapping(/* paths */ {"/a", "/b"})
  String a() { return ""; }
  @PostMapping(/* p */ "/c")
  String c() { return ""; }
}
"""
    model = parse_file(SourceFile(0, "Api.java", "Api.java", "java", java))
    assert [(r.method, r.path) for r in model.routes] == [
        ("GET", "/api/a"),
        ("GET", "/api/b"),
        ("GET", "/v1/a"),
        ("GET", "/v1/b"),
        ("POST", "/api/c"),
        ("POST", "/v1/c"),
    ]


def test_spring_mappings_with_no_path_or_a_list_of_paths_give_their_routes():
    text = SPRING.read_text(encoding="utf-8")
    model = parse_file(SourceFile(0, "Mappings.java", "Mappings.java", "java", text))
    assert [(r.method, r.path) for r in model.routes] == [
        ("GET", "/items/{id}"),
        ("GET", "/api"),
        ("POST", "/api"),
        ("PUT", "/api"),
        ("GET", "/v1/orders/"),
        ("GET", "/v1/orders/home"),
        ("GET", "/v2/orders/"),
        ("GET", "/v2/orders/home"),
        ("POST", "/v1/orders/a"),
        ("POST", "/v1/orders/b"),
        ("POST", "/v2/orders/a"),
        ("POST", "/v2/orders/b"),
        ("DELETE", "/v1/orders"),
        ("DELETE", "/v2/orders"),
        ("GET", "/shop"),
        ("GET", "/store"),
        ("GET", "/cm/a"),
        ("GET", "/cm/b"),
        ("POST", "/cm/c"),
    ]


def _express_routes(text: str) -> list[tuple[str, str]]:
    """The method and path of each route a TypeScript file registers.

    @param text (str): the file text.
    @return (list[tuple[str, str]]): the routes, in document order.
    """
    model = parse_file(SourceFile(0, "r.ts", "r.ts", "typescript", text))
    return [(r.method, r.path) for r in model.routes]


EXPRESS_HEAD = 'import express, { Router } from "express";\nconst app = express();\nconst api = Router();\nfunction h(req, res) {}\n'


def test_express_routes_chained_off_route_register_one_endpoint_per_verb():
    text = EXPRESS_HEAD + 'app.route("/books").get(h).post(h);\napi.route("/shelves").all(h).put(h).delete(h);\n'
    assert _express_routes(text) == [
        ("GET", "/books"),
        ("POST", "/books"),
        ("PUT", "/shelves"),
        ("DELETE", "/shelves"),
    ]


def test_express_route_chains_on_app_or_router_register_without_a_binding_like_direct_routes():
    text = 'import app from "./app";\nfunction h(req, res) {}\napp.route("/x").get(h);\napp.get("/y", h);\n'
    assert _express_routes(text) == [("GET", "/x"), ("GET", "/y")]


def test_express_sub_router_takes_each_literal_prefix_it_is_mounted_at():
    assert _express_routes(EXPRESS_HEAD + 'api.get("/items", h);\napp.use("/api", api);\n') == [("GET", "/api/items")]
    with_middleware = EXPRESS_HEAD + 'api.get("/items", h);\napp.use("/api", auth, api);\n'
    assert _express_routes(with_middleware) == [("GET", "/api/items")]
    listed = EXPRESS_HEAD + 'api.get("/items", h);\napp.use(["/a", "/b"], api);\n'
    assert _express_routes(listed) == [("GET", "/a/items"), ("GET", "/b/items")]
    twice = EXPRESS_HEAD + 'api.get("/items", h);\napp.use("/v1", api);\napp.use("/v2", api);\n'
    assert _express_routes(twice) == [("GET", "/v1/items"), ("GET", "/v2/items")]


def test_express_sub_router_mounted_at_the_root_keeps_its_own_paths():
    assert _express_routes(EXPRESS_HEAD + 'api.get("/items", h);\napp.use(api);\n') == [("GET", "/items")]
    both = EXPRESS_HEAD + 'api.get("/items", h);\napp.use(api);\napp.use("/api", api);\n'
    assert _express_routes(both) == [("GET", "/items"), ("GET", "/api/items")]
    inline = EXPRESS_HEAD + 'api.get("/items", h);\napp.use((req, res, next) => next(), api);\n'
    assert _express_routes(inline) == [("GET", "/items")]


def test_express_first_argument_that_is_not_a_path_is_middleware_so_the_router_is_mounted_at_the_root():
    called = EXPRESS_HEAD + 'api.get("/items", h);\napp.use(express.json(), api);\n'
    assert _express_routes(called) == [("GET", "/items")]
    several = EXPRESS_HEAD + 'api.get("/items", h);\napp.use(cors(), helmet(), api);\n'
    assert _express_routes(several) == [("GET", "/items")]
    listed = EXPRESS_HEAD + 'api.get("/items", h);\napp.use([cors(), helmet()], api);\n'
    assert _express_routes(listed) == [("GET", "/items")]
    named = EXPRESS_HEAD + 'api.get("/items", h);\napp.use(auth, api);\n'
    assert _express_routes(named) == [("GET", "/items")]
    member = EXPRESS_HEAD + 'api.get("/items", h);\napp.use(passport.session, api);\n'
    assert _express_routes(member) == [("GET", "/items")]
    created = EXPRESS_HEAD + 'api.get("/items", h);\napp.use(new Limiter(), api);\n'
    assert _express_routes(created) == [("GET", "/items")]
    awaited = EXPRESS_HEAD + 'api.get("/items", h);\napp.use(await mw(), api);\n'
    assert _express_routes(awaited) == [("GET", "/items")]
    either = EXPRESS_HEAD + 'api.get("/items", h);\napp.use(auth || noop, api);\n'
    assert _express_routes(either) == [("GET", "/items")]
    prefixed = EXPRESS_HEAD + 'api.get("/items", h);\napp.use("/api", express.json(), api);\n'
    assert _express_routes(prefixed) == [("GET", "/api/items")]


def test_express_nested_mounts_join_every_prefix_up_to_the_app_and_stop_at_a_cycle():
    nested = EXPRESS_HEAD + 'const v1 = Router();\nv1.get("/x", h);\napi.use("/v1", v1);\napp.use("/api", api);\n'
    assert _express_routes(nested) == [("GET", "/api/v1/x")]
    cycle = EXPRESS_HEAD + 'api.get("/items", h);\napi.use("/x", app);\napp.use("/api", api);\n'
    assert _express_routes(cycle) == [("GET", "/api/items")]


def test_express_dynamic_mount_prefix_serves_no_endpoint_and_other_objects_mount_nothing():
    dynamic = EXPRESS_HEAD + 'api.get("/items", h);\napp.use(`/v${version}`, api);\n'
    assert _express_routes(dynamic) == []
    joined = EXPRESS_HEAD + 'api.get("/items", h);\napp.use(base + "/v1", api);\n'
    assert _express_routes(joined) == []
    pattern = EXPRESS_HEAD + 'api.get("/items", h);\napp.use(/\\/v[12]/, api);\n'
    assert _express_routes(pattern) == []
    chosen = EXPRESS_HEAD + 'api.get("/items", h);\napp.use(flag ? "/a" : "/b", api);\n'
    assert _express_routes(chosen) == []
    fallback = EXPRESS_HEAD + 'api.get("/items", h);\napp.use(process.env.BASE || "/api", api);\n'
    assert _express_routes(fallback) == []
    other = EXPRESS_HEAD + 'const i18n = makeI18n();\napi.get("/items", h);\ni18n.use("/z", api);\n'
    assert _express_routes(other) == [("GET", "/items")]


def test_express_route_chains_accept_a_template_literal_path_without_substitutions():
    text = EXPRESS_HEAD + "app.route(`/c`).get(h);\napp.route(`/d/${id}`).get(h);\n"
    assert _express_routes(text) == [("GET", "/c")]
