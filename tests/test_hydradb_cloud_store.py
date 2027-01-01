import asyncio
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from helpers import run

from selfgraph import HydraDBCloudStore, SelfGraphError, TransientError
from selfgraph._doctor import doctor_report
from selfgraph.runtime import GraphSettings, check_settings
from selfgraph.stores import hydradb_cloud

KEY = "sk-test-secret"


class _SilentHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass


@pytest.fixture
def api():
    opened = []

    def start(answer):
        sent = []

        class Handler(_SilentHandler):
            def do_POST(self):
                raw = self.rfile.read(int(self.headers["Content-Length"]))
                sent.append({**json.loads(raw), "to": (self.path, self.headers["Authorization"]), "size": len(raw)})
                status, reply = answer()
                self.close_connection = status is None
                if status is not None:
                    body = json.dumps(reply).encode()
                    self.send_response(status)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        store = HydraDBCloudStore("acme", api_key=KEY, uri=f"http://127.0.0.1:{server.server_port}")
        opened.append((server, thread, store))
        return sent, server, store

    yield start
    for server, thread, store in opened:
        run(store.close())
        server.shutdown()
        server.server_close()
        thread.join()


def rows(*found):
    return 200, {"success": True, "data": list(found)}


def test_a_node_read_projects_its_properties_and_keeps_its_own_id(api, capsys):
    sent, _, store = api(lambda: rows({"n": {"id": "person:ann", "name": "Ann", "_keys": ["ann"]}}))
    assert run(store.get_node("default", "Entity", "person:ann")) == {"id": "person:ann", "name": "Ann"}
    assert sent[0]["to"] == ("/byog/query", f"Bearer {KEY}")
    assert (sent[0]["database"], sent[0]["collection"]) == ("acme", "selfgraph")
    assert capsys.readouterr() == ("", "")


def test_doctor_reads_and_creates_no_index(api):
    sent, server, _ = api(lambda: rows())
    uri = f"http://127.0.0.1:{server.server_port}"
    report = run(doctor_report(GraphSettings(store="hydradb-cloud", uri=uri, database="acme", auth=KEY)))
    assert {check["name"]: check["status"] for check in report["checks"]}["store"] == "ok"
    assert sent and not [r["query"] for r in sent if "CREATE" in r["query"] or "MERGE" in r["query"]]


def test_a_write_over_the_request_limit_is_split(api):
    sent, _, store = api(lambda: rows())
    run(store.upsert_nodes("default", "Chunk", [(f"c{i}", {"id": f"c{i}", "text": "é" * 20_000}) for i in range(20)]))
    assert [row["id"] for r in sent for row in r["params"]["rows"]] == [f"c{i}" for i in range(20)]
    assert len(sent) > 1 and max(r["size"] for r in sent) <= 256 * 1024


@pytest.mark.parametrize(
    ("status", "code", "transient"),
    [
        (0, "store_unreachable", False),
        (400, "cypher_run_limit", False),
        (401, "store_auth_failed", False),
        (402, "plan_limit", False),
        (403, "store_auth_failed", False),
        (404, "database_not_found", False),
        (413, "write_too_large", False),
        (429, "store_busy", True),
        (500, "store_busy", True),
        (None, "connection_lost", True),
    ],
)
def test_each_failure_has_a_code_and_never_shows_the_key(api, status, code, transient):
    _, server, store = api(lambda: (status, {"detail": {"message": "over the execution time budget"}}))
    if status == 0:
        server.shutdown()
        server.server_close()
    with pytest.raises(SelfGraphError) as raised:
        run(store.get_node("default", "Entity", "x"))
    assert raised.value.code == code and isinstance(raised.value, TransientError) is transient
    assert not status or "over the execution time budget" in str(raised.value)
    assert KEY not in f"{raised.value!r}{store.__dict__}"


def test_a_write_waits_for_the_lease_and_frees_it(api, monkeypatch):
    monkeypatch.setattr(hydradb_cloud, "_WRITE_WAIT", 0.15)
    free = [False, True]
    sent, _, store = api(lambda: rows({"holder": "me"}) if free and free.pop(0) else rows())

    async def write():
        async with store.transaction():
            await store.upsert_node("default", "Entity", "x", {"id": "x"})

    run(write())
    take, again, *_, release = sent
    assert take["params"]["holder"] == again["params"]["holder"] == release["params"]["holder"]
    assert release["query"].endswith("SET l.holder = '', l.until = 0")
    with pytest.raises(TransientError) as raised:
        run(write())
    assert raised.value.code == "write_conflict"


def test_a_write_through_a_second_client_of_the_graph_joins_the_running_one(api):
    sent, server, store = api(lambda: rows({"holder": "me"}))
    second = HydraDBCloudStore("acme", api_key=KEY, uri=f"http://127.0.0.1:{server.server_port}")

    async def write():
        async with store.transaction(), second.transaction():
            await second.upsert_node("default", "Entity", "x", {"id": "x"})
        await second.close()

    run(write())
    assert len([r for r in sent if r["query"].startswith("MERGE (l:_SgLease")]) == 1


def test_joined_write_stops_on_owner_exit_while_other_graphs_and_background_writes_proceed(api, monkeypatch):
    sent, _, store = api(lambda: rows({"holder": "me"}))
    second = HydraDBCloudStore("acme", api_key=KEY, uri=store.uri)
    other = HydraDBCloudStore("other", api_key=KEY, uri=store.uri)

    async def write():
        joined, released = asyncio.Event(), asyncio.Event()

        async def child():
            async with second.transaction() as tx:
                joined.set()
                await released.wait()
                await tx.run_cypher("CREATE (:Late)")

        async def later():
            await released.wait()
            for client in (store, second):
                async with client.transaction() as tx:
                    await tx.run_cypher("CREATE (:Fresh)")

        term = hydradb_cloud._WRITE_LEASE_MS
        monkeypatch.setattr(hydradb_cloud, "_WRITE_LEASE_MS", 0)
        async with store.transaction():
            monkeypatch.setattr(hydradb_cloud, "_WRITE_LEASE_MS", term)
            async with other.transaction() as tx:
                await tx.run_cypher("CREATE (:Allowed)")
                with pytest.raises(TransientError) as expired:
                    async with second.transaction() as bad:
                        await bad.run_cypher("CREATE (:Expired)")
                assert expired.value.code == "write_conflict"
            child_task, bg_task = asyncio.create_task(child()), asyncio.create_task(later())
            await asyncio.wait_for(joined.wait(), 5)
        released.set()
        with pytest.raises(TransientError) as closed:
            await child_task
        assert closed.value.code == "write_conflict"
        await bg_task

    try:
        run(write())
        assert [(r["database"], r["query"]) for r in sent if "_SgLease" not in r["query"]] == [
            ("other", "CREATE (:Allowed)"),
            ("acme", "CREATE (:Fresh)"),
            ("acme", "CREATE (:Fresh)"),
        ]
        assert sum(r["query"].startswith("MERGE (l:_SgLease") for r in sent) == 4
    finally:
        run(second.close())
        run(other.close())


def test_a_snapshot_read_that_lost_its_lease_fails(api, monkeypatch):
    monkeypatch.setattr(hydradb_cloud, "_WRITE_LEASE_MS", 300)
    taken = [True]
    _, _, store = api(lambda: rows({"holder": "me"}) if taken and taken.pop() else rows())

    async def read():
        async with store.read_snapshot():
            await asyncio.sleep(0.4)

    with pytest.raises(TransientError) as raised:
        run(read())
    assert raised.value.code == "write_conflict"


def test_a_write_drains_its_last_renewal_before_it_frees_the_lease(monkeypatch, capsys):
    monkeypatch.setattr(hydradb_cloud, "_WRITE_LEASE_MS", 600)
    seen, paused = [], threading.Event()

    class Handler(_SilentHandler):
        def do_POST(self):
            sent = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            query, holder = sent["query"], sent["params"]["holder"]
            if query.startswith("MERGE (l:_SgLease"):
                seen.append("take")
                data = [{"holder": holder}]
            elif "RETURN l.holder" in query:
                seen.append("renew_start")
                paused.wait(5)
                seen.append("renew_end")
                data = [{"holder": holder}]
            else:
                seen.append("free")
                data = []
            body = json.dumps({"data": data}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    def answer_the_paused_renewal():
        deadline = time.monotonic() + 0.5
        while "free" not in seen and time.monotonic() < deadline:
            time.sleep(0.005)
        paused.set()

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
    thread.start()
    threading.Thread(target=answer_the_paused_renewal, daemon=True).start()
    store = HydraDBCloudStore("acme", api_key=KEY, uri=f"http://127.0.0.1:{server.server_port}")

    async def write():
        async with store._hold_writers():
            while "renew_start" not in seen:
                await asyncio.sleep(0.005)
        await store.close()

    try:
        run(write())
    finally:
        paused.set()
        run(store.close())
        server.shutdown()
        server.server_close()
        thread.join()
    assert seen == ["take", "renew_start", "renew_end", "free"]
    assert capsys.readouterr() == ("", "")


def test_a_write_frees_its_lease_when_the_renewal_reply_lags_past_the_drain(monkeypatch, capsys):
    monkeypatch.setattr(hydradb_cloud, "_WRITE_LEASE_MS", 600)
    seen, stop, exited = [], threading.Event(), threading.Event()

    class Handler(_SilentHandler):
        def do_POST(self):
            sent = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            query, holder = sent["query"], sent["params"]["holder"]
            if query.startswith("MERGE (l:_SgLease"):
                seen.append("take")
                data = [{"holder": holder}]
            elif "RETURN l.holder" in query:
                seen.append("renew_start")
                if stop.wait(5):
                    self.close_connection = True
                    exited.set()
                    return
                data = [{"holder": holder}]
            else:
                seen.append("free")
                data = []
            body = json.dumps({"data": data}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
    thread.start()
    store = HydraDBCloudStore("acme", api_key=KEY, uri=f"http://127.0.0.1:{server.server_port}")

    async def write():
        async with store._hold_writers():
            while "renew_start" not in seen:
                await asyncio.sleep(0.005)
        await store.close()

    try:
        run(write())
    finally:
        stop.set()
        if "renew_start" in seen:
            exited.wait(5)
        run(store.close())
        server.shutdown()
        server.server_close()
        thread.join()
    assert seen == ["take", "renew_start", "free"]
    assert capsys.readouterr() == ("", "")


def test_opening_a_ready_collection_takes_one_request(api):
    sent, _, store = api(lambda: rows({"id": "backfilled"}))
    run(store.initialize())
    assert len(sent) == 1


@pytest.mark.parametrize(
    ("settings", "field"),
    [
        ({"auth": ("neo4j", KEY)}, "auth"),
        ({"auth": f"{KEY}\n"}, "auth"),
        ({"database": None}, "database"),
        ({"uri": "http://api.hydradb.com"}, "uri"),
        ({"uri": f"https://{KEY}@api.hydradb.com"}, "uri"),
    ],
)
def test_settings_are_checked_before_any_request(settings, field):
    valid = {"store": "hydradb-cloud", "auth": KEY, "database": "acme"}
    check_settings(GraphSettings(**valid))
    with pytest.raises(SelfGraphError) as raised:
        check_settings(GraphSettings(**{**valid, **settings}))
    assert (raised.value.code, raised.value.field) == ("invalid_setting", field)
    assert KEY not in str(raised.value)


def test_raw_rows_keep_every_column_and_key(api):
    _, _, store = api(lambda: rows({"_keys": 1, "m": {"_lock": 2, "a": 3}}))
    assert run(store.run_cypher("RETURN 1 AS _keys")).rows == [{"_keys": 1, "m": {"_lock": 2, "a": 3}}]


def test_a_server_message_that_echoes_the_key_hides_it(api):
    _, _, store = api(lambda: (400, {"detail": {"message": f"key {KEY} is not allowed"}}))
    with pytest.raises(SelfGraphError) as raised:
        run(store.get_node("default", "Entity", "x"))
    assert "key *** is not allowed" in str(raised.value)
    assert KEY not in f"{raised.value!s}{raised.value!r}{raised.value.to_dict()}"


def test_a_writer_that_lost_its_lease_stops_before_its_next_batch(monkeypatch, capsys):
    monkeypatch.setattr(hydradb_cloud, "_WRITE_LEASE_MS", 300)
    lease = {"holder": "", "until": 0.0}
    failing, written = set(), []

    class Handler(_SilentHandler):
        def do_POST(self):
            sent = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            who, query, params = self.headers["Authorization"], sent["query"], sent["params"]
            now = time.monotonic() * 1000
            data, status = [], 200
            if query.startswith("MERGE (l:_SgLease"):
                if lease["until"] < now:
                    lease.update(holder=params["holder"], until=now + params["term"])
                    data = [{"holder": params["holder"]}]
            elif query.startswith("MATCH (l:_SgLease"):
                if who in failing and "RETURN l.holder" in query:
                    status = 500
                elif lease["holder"] == params["holder"]:
                    if "RETURN l.holder" in query:
                        lease["until"] = now + params["term"]
                        data = [{"holder": params["holder"]}]
                    else:
                        lease.update(holder="", until=0)
            else:
                written.append((who, json.dumps(params)))
            body = json.dumps({"data": data} if status == 200 else {"detail": "down"}).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
    thread.start()
    uri = f"http://127.0.0.1:{server.server_port}"
    a = HydraDBCloudStore("acme", api_key="key-a", uri=uri)
    b = HydraDBCloudStore("acme", api_key="key-b", uri=uri)

    async def write(store, id):
        async with store.transaction():
            await store.upsert_node("default", "Chunk", id, {"id": id})

    paused = threading.Event()
    other = threading.Thread(target=lambda: (paused.wait(5), asyncio.run(write(b, "from-b"))))
    other.start()

    async def first():
        async with a.transaction():
            await a.upsert_node("default", "Chunk", "a-1", {"id": "a-1"})
            failing.add("Bearer key-a")
            paused.set()
            await asyncio.to_thread(other.join, 5)
            failing.discard("Bearer key-a")
            with pytest.raises(TransientError) as lost:
                await write(b, "a-2")
            assert lost.value.code == "write_conflict"
            await write(a, "a-2")

    try:
        with pytest.raises(TransientError) as raised:
            run(first())
        assert raised.value.code == "write_conflict"
        assert any(who == "Bearer key-b" and "from-b" in p for who, p in written)
        assert [who for who, p in written if "a-2" in p] == []
    finally:
        run(a.close())
        run(b.close())
        server.shutdown()
        server.server_close()
        thread.join()
    assert capsys.readouterr() == ("", "")
