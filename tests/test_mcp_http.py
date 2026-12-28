import asyncio
import importlib.util
import os
import re
import select
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

import pytest

import selfgraph
import selfgraph.mcp.server as srv
from selfgraph.errors import ValidationError
from selfgraph.runtime import GraphSettings

FACTS = {
    "entities": [{"name": "Ann", "type": "Person"}, {"name": "Acme", "type": "Company"}],
    "relations": [{"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}],
}
needs_http = pytest.mark.skipif(
    importlib.util.find_spec("mcp") is None or importlib.util.find_spec("kuzu") is None,
    reason="mcp and kuzu are needed",
)


def free_port() -> int:
    """Ask the OS for a port nothing listens on.

    @return (int): the port.
    """
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def listening(port: int) -> bool:
    """Whether something accepts connections on a local port.

    @param port (int): the port.
    @return (bool): True once the server listens.
    """
    with socket.socket() as s:
        return s.connect_ex(("127.0.0.1", port)) == 0


def post(url: str, headers: dict[str, str]) -> tuple[int, str]:
    """POST an empty JSON body and return the status and body, whatever the status.

    @param url (str): the endpoint.
    @param headers (dict[str, str]): extra request headers.
    @return (tuple[int, str]): the status and the response text.
    """
    request = urllib.request.Request(url, b"{}", {"Content-Type": "application/json", **headers}, method="POST")
    try:
        with urllib.request.urlopen(request) as response:
            return response.status, response.read().decode()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode()


async def session_calls(url: str, calls: list[tuple[str, dict]], token: str = "s3cret") -> list[dict]:
    """Open one MCP session over HTTP with the bearer token and call tools in order.

    @param url (str): the endpoint.
    @param calls (list[tuple[str, dict]]): the tool names and arguments.
    @param token (str): the bearer token to send.
    @return (list[dict]): each call's structured content.
    """
    import httpx2
    from mcp import ClientSession
    from mcp.client.streamable_http import streamable_http_client

    async with (
        httpx2.AsyncClient(headers={"Authorization": f"Bearer {token}"}) as http,
        streamable_http_client(url, http_client=http) as (read, write),
        ClientSession(read, write) as session,
    ):
        await session.initialize()
        return [(await session.call_tool(name, args)).structured_content for name, args in calls]


@pytest.fixture
def http_server(tmp_path):
    """Run `selfgraph mcp --transport http` on a free port, allowing graph.example.com, with the token from the env.

    @param tmp_path (Path): a folder for the Kuzu file.
    @return (Iterator[str]): the endpoint URL while the server runs.
    """
    port = free_port()
    source = os.path.dirname(os.path.dirname(selfgraph.__file__))
    env = {**os.environ, "SELFGRAPH_MCP_TOKEN": "s3cret", "PYTHONPATH": source}
    command = [sys.executable, "-m", "selfgraph", "--store", "kuzu", "--uri", str(tmp_path / "g.kuzu")]
    flags = ["--port", str(port), "--allowed-host", "graph.example.com"]
    proc = subprocess.Popen([*command, "mcp", "--transport", "http", *flags], env=env)
    try:
        deadline = time.monotonic() + 30
        while not listening(port):
            assert proc.poll() is None and time.monotonic() < deadline
            time.sleep(0.1)
        yield f"http://127.0.0.1:{port}/mcp"
    finally:
        proc.terminate()
        proc.wait(10)


@needs_http
def test_http_server_needs_the_token_a_loopback_host_and_keeps_hints_and_evidence_per_session(http_server):
    assert post(http_server, {}) == (401, '{"error":"a valid bearer token is required"}')
    assert post(http_server, {"Authorization": "Bearer wrong"})[0] == 401
    proxied = "; behind a reverse proxy, pass its public name to --allowed-host (or SELFGRAPH_MCP_ALLOWED_HOSTS)"
    assert post(http_server, {"Host": "evil.example:80"}) == (
        403,
        f'{{"error":"the Host header must name a loopback address{proxied}"}}',
    )
    assert post(http_server, {"Origin": "http://evil.example"}) == (
        403,
        f'{{"error":"the Origin header must name a loopback address{proxied}"}}',
    )
    proxy = {"Host": "Graph.Example.com:443", "Origin": "https://graph.example.com"}
    assert post(http_server, proxy) == (401, '{"error":"a valid bearer token is required"}')
    numbered = ("retrieve", {"query": "Ann", "numbered": True})
    calls = [("list_namespaces", {}), ("nope", {}), ("nope", {}), ("insert_facts", {"facts": FACTS}), numbered]
    first = asyncio.run(session_calls(http_server, [*calls, numbered]))
    second = asyncio.run(session_calls(http_server, [calls[1], numbered]))
    assert first[0]["active"] == "default"
    assert first[1]["error"] == "unknown tool 'nope'" and "hint" in first[1]
    assert "hint" not in first[2]
    assert "hint" in second[0]
    held = len(first[4]["evidence"])
    assert held and first[5]["evidence"][0]["n"] == held + 1
    assert second[1]["evidence"][0]["n"] == 1


@needs_http
@pytest.mark.parametrize("flags", [[], ["--token", "fixed-token"]])
def test_http_server_on_loopback_always_needs_a_token_announces_itself_and_logs_refusals(tmp_path, flags):
    port = free_port()
    source = os.path.dirname(os.path.dirname(selfgraph.__file__))
    env = {k: v for k, v in os.environ.items() if k != "SELFGRAPH_MCP_TOKEN"} | {"PYTHONPATH": source}
    command = [sys.executable, "-m", "selfgraph", "--store", "kuzu", "--uri", str(tmp_path / "g.kuzu")]
    proc = subprocess.Popen(
        [*command, "mcp", "--transport", "http", "--port", str(port), *flags],
        env=env,
        stderr=subprocess.PIPE,
        text=True,
    )
    url = f"http://127.0.0.1:{port}/mcp"
    try:
        token = "fixed-token"
        assert select.select([proc.stderr], [], [], 30)[0], "no startup line on stderr"
        line = proc.stderr.readline()
        if flags:
            assert line == (f"selfgraph mcp: serving {url}; every request must send the bearer token that was set\n")
        else:
            found = re.fullmatch(
                rf"selfgraph mcp: serving {url}; no token was set, so every request must send "
                r"'Authorization: Bearer ([A-Za-z0-9_-]{43})'; set a fixed token with SELFGRAPH_MCP_TOKEN or --token-file\n",
                line,
            )
            assert found, line
            token = found.group(1)
        deadline = time.monotonic() + 30
        while not listening(port):
            assert proc.poll() is None and time.monotonic() < deadline
            time.sleep(0.1)
        assert post(url, {}) == (401, '{"error":"a valid bearer token is required"}')
        assert asyncio.run(session_calls(url, [("list_namespaces", {})], token))[0]["active"] == "default"
    finally:
        proc.terminate()
        rest = proc.communicate(timeout=10)[1]
    assert "selfgraph mcp: refused a request from 127.0.0.1 with 401: a valid bearer token is required" in rest
    assert "no token was set" not in rest and "serving" not in rest


@needs_http
def test_http_server_answers_healthz_without_a_token_and_logs_served_requests_on_request(tmp_path):
    port = free_port()
    (tmp_path / "token").write_text("fake-token-0123456789\n")
    source = os.path.dirname(os.path.dirname(selfgraph.__file__))
    env = {k: v for k, v in os.environ.items() if k != "SELFGRAPH_MCP_TOKEN"} | {"PYTHONPATH": source}
    command = [sys.executable, "-m", "selfgraph", "--store", "kuzu", "--uri", str(tmp_path / "g.kuzu"), "mcp"]
    flags = ["--transport", "http", "--port", str(port), "--token-file", str(tmp_path / "token"), "--access-log"]
    proc = subprocess.Popen([*command, *flags], env=env, stderr=subprocess.PIPE, text=True)
    url = f"http://127.0.0.1:{port}"
    try:
        deadline = time.monotonic() + 30
        while not listening(port):
            assert proc.poll() is None and time.monotonic() < deadline
            time.sleep(0.1)
        with urllib.request.urlopen(f"{url}/healthz") as response:
            assert (response.status, response.read()) == (200, b'{"status":"ok"}')
        assert post(f"{url}/%68ealthz", {})[0] == 401
        assert post(f"{url}/mcp?x=1", {"Authorization": "Bearer fake-token-0123456789"})[0] != 401
    finally:
        proc.terminate()
        rest = proc.communicate(timeout=10)[1]
    assert re.search(r"^selfgraph mcp: served POST /mcp from 127\.0\.0\.1 with \d{3}$", rest, re.MULTILINE), rest
    assert "healthz" not in rest and "fake-token" not in rest and rest.count("refused") == 1


@needs_http
def test_run_http_names_a_port_in_use_before_announcing_itself(tmp_path, capsys):
    with socket.socket() as held:
        held.bind(("127.0.0.1", 0))
        held.listen()
        port = held.getsockname()[1]
        with pytest.raises(ValidationError) as caught:
            srv.run_http(GraphSettings(store="kuzu", uri=str(tmp_path / "g.kuzu")), port=port, token="fake-token")
    assert (caught.value.code, caught.value.field, str(caught.value).splitlines()[0]) == (
        "invalid_setting",
        "port",
        f"port {port} on 127.0.0.1 is already in use; stop what listens there or pass another --port",
    )
    assert "serving" not in capsys.readouterr().err


@needs_http
def test_run_http_names_a_host_this_machine_does_not_have(tmp_path, capsys):
    settings = GraphSettings(store="kuzu", uri=str(tmp_path / "g.kuzu"))
    with pytest.raises(ValidationError) as caught:
        srv.run_http(settings, host="192.0.2.1", port=8765, token="fake-token-0123456789")
    assert (caught.value.code, caught.value.field, str(caught.value).splitlines()[0]) == (
        "invalid_setting",
        "host",
        "cannot listen on port 8765 of 192.0.2.1; pass a --host this machine has and a --port you may open",
    )
    assert "serving" not in capsys.readouterr().err


def test_listen_skips_the_addresses_this_machine_does_not_have(monkeypatch):
    port = free_port()
    stream = (socket.SOCK_STREAM, socket.IPPROTO_TCP, "")
    found = [
        (9999, *stream, ("::1", port, 0, 0)),
        (socket.AF_INET, *stream, ("192.0.2.1", port)),
        (socket.AF_INET, *stream, ("127.0.0.1", port)),
    ]
    monkeypatch.setattr(socket, "getaddrinfo", lambda *_, **__: found)
    (sock,) = srv._listen("localhost", port)
    with sock:
        assert sock.getsockname() == ("127.0.0.1", port)
        assert listening(port)


@needs_http
def test_run_http_closes_its_sockets_when_startup_fails(tmp_path, monkeypatch):
    opened = []
    listen = srv._listen
    monkeypatch.setattr(srv, "_listen", lambda *args: opened.extend(listen(*args)) or opened)

    def broken(line):
        raise OSError("stderr is gone")

    monkeypatch.setattr(srv, "write_stderr", broken)
    with pytest.raises(OSError, match="stderr is gone"):
        srv.run_http(GraphSettings(store="kuzu", uri=str(tmp_path / "g.kuzu")), port=free_port(), token="fake-token")
    assert opened and all(sock.fileno() == -1 for sock in opened)


def test_http_options_read_the_token_file(monkeypatch, tmp_path):
    monkeypatch.setenv("SELFGRAPH_MCP_TOKEN", "from-the-env-0123456789")
    path = tmp_path / "token"
    path.write_text("fake-token-0123456789\n")
    assert srv._http_options("0.0.0.0", 8765, None, str(path)) == ("0.0.0.0", 8765, "fake-token-0123456789")
    for token, text, message in [
        ("fake-token-0123456789", "x", "pass --token or --token-file, not both"),
        (None, "\n", f"the token file {str(path)!r} is empty"),
    ]:
        path.write_text(text)
        with pytest.raises(ValidationError) as caught:
            srv._http_options("127.0.0.1", 8765, token, str(path))
        assert (caught.value.code, caught.value.field, str(caught.value).splitlines()[0]) == (
            "invalid_setting",
            "token",
            message,
        )


def test_http_options_refuse_a_short_token_only_off_loopback(monkeypatch):
    monkeypatch.delenv("SELFGRAPH_MCP_TOKEN", raising=False)
    with pytest.raises(ValidationError) as caught:
        srv._http_options("0.0.0.0", 8765, "a")
    assert (caught.value.code, caught.value.field, str(caught.value).splitlines()[0]) == (
        "invalid_setting",
        "token",
        "host '0.0.0.0' is not a loopback address, so the token must be at least 16 characters, got 1; pass a "
        "random one, such as the output of openssl rand -hex 32",
    )
    assert srv._http_options("127.0.0.1", 8765, "a") == ("127.0.0.1", 8765, "a")
    assert srv._http_options("0.0.0.0", "8765", "x" * 16) == ("0.0.0.0", 8765, "x" * 16)


@pytest.mark.parametrize(
    "token", ["fake-token-0123456789\r", "fake-token-0123456789 ", "\tfake-token-0123456789", "fake\x7ftoken"]
)
def test_http_options_refuse_a_token_no_client_can_send(monkeypatch, token):
    monkeypatch.delenv("SELFGRAPH_MCP_TOKEN", raising=False)
    with pytest.raises(ValidationError) as caught:
        srv._http_options("127.0.0.1", 8765, token)
    assert (caught.value.code, caught.value.field, str(caught.value).splitlines()[0]) == (
        "invalid_setting",
        "token",
        "the token has leading or trailing whitespace or a control character, which no HTTP client can send; "
        "remove it, such as a \\r left by a file saved with Windows line endings",
    )
    monkeypatch.setenv("SELFGRAPH_MCP_TOKEN", token)
    with pytest.raises(ValidationError):
        srv._http_options("127.0.0.1", 8765, None)
    assert srv._http_options("127.0.0.1", 8765, "fake token") == ("127.0.0.1", 8765, "fake token")


def test_run_http_names_the_variable_a_bad_token_or_host_came_from(monkeypatch, tmp_path):
    settings = GraphSettings(store="sqlite", uri=":memory:")
    for name, value, field in [("TOKEN", "fake token ", "token"), ("ALLOWED_HOSTS", "a.example,b/c", "allowed_hosts")]:
        monkeypatch.setenv(f"SELFGRAPH_MCP_{name}", value)
        with pytest.raises(ValidationError, match=rf" \(from SELFGRAPH_MCP_{name}\)$") as caught:
            srv.run_http(settings)
        assert caught.value.field == field and "fake token" not in str(caught.value)
        monkeypatch.delenv(f"SELFGRAPH_MCP_{name}")
    path = tmp_path / "token"
    path.write_text("fake token \n")
    monkeypatch.setenv("SELFGRAPH_MCP_TOKEN", "fake token ")
    with pytest.raises(ValidationError, match="the token has leading or trailing whitespace") as caught:
        srv.run_http(settings, token_file=str(path))
    assert "from SELFGRAPH_MCP_TOKEN" not in str(caught.value)


def test_http_options_refuse_a_token_outside_ascii():
    with pytest.raises(ValidationError) as caught:
        srv._http_options("127.0.0.1", 8765, "fake-t\u00f6ken-0123456789")
    assert (caught.value.code, caught.value.field, str(caught.value).splitlines()[0]) == (
        "invalid_setting",
        "token",
        "the token has a character outside ASCII, which HTTP clients refuse or encode differently; "
        "pass a random one, such as the output of openssl rand -hex 32",
    )


def test_http_refusal_takes_the_bearer_scheme_in_any_case():
    for sent in ("Bearer fake-token", "bearer fake-token", "BEARER fake-token"):
        assert srv._http_refusal({"authorization": sent}, False, "fake-token") is None
    for sent in ("Bearer other", "Basic fake-token", "bearerfake-token", "Bearer  fake-token"):
        assert srv._http_refusal({"authorization": sent}, False, "fake-token") == (
            401,
            "a valid bearer token is required",
        )


def test_http_refusal_accepts_only_the_allowed_hosts_on_loopback():
    allowed = srv._allowed_hosts(["Graph.Example.com", "[FD00::1]"])
    token = {"authorization": "Bearer fake-token"}
    for host, origin in [
        ("graph.example.com:443", "https://GRAPH.example.com"),
        ("[fd00::1]:8443", "http://[fd00::1]"),
    ]:
        assert srv._http_refusal({**token, "host": host, "origin": origin}, True, "fake-token", allowed) is None
        assert srv._http_refusal({**token, "host": host}, True, "fake-token")[0] == 403
    assert srv._http_refusal({**token, "host": "evil.example"}, True, "fake-token", allowed)[0] == 403
    assert srv._http_refusal({**token, "host": "127.0.0.1", "origin": "http://evil.example"}, True, "x", allowed) == (
        403,
        "the Origin header must name a loopback address; behind a reverse proxy, pass its public name to "
        "--allowed-host (or SELFGRAPH_MCP_ALLOWED_HOSTS)",
    )


def test_allowed_hosts_read_the_env_only_without_the_option(monkeypatch):
    monkeypatch.setenv("SELFGRAPH_MCP_ALLOWED_HOSTS", " Graph.Example.com, 10.0.0.5 ,")
    assert srv._allowed_hosts(None) == {"graph.example.com", "10.0.0.5"}
    assert srv._allowed_hosts(["other.example"]) == {"other.example"}
    monkeypatch.delenv("SELFGRAPH_MCP_ALLOWED_HOSTS")
    assert srv._allowed_hosts(None) == frozenset()


def test_cli_mcp_forwards_the_allowed_hosts(monkeypatch):
    from selfgraph.cli import main

    seen = []
    monkeypatch.setattr(srv, "run_http", lambda settings, **options: seen.append(options["allowed_hosts"]))
    flags = ["--transport", "http", "--allowed-host", "a.example", "--allowed-host", "b.example"]
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp", *flags]) == 0
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp", "--transport", "http"]) == 0
    assert seen == [["a.example", "b.example"], None]


@pytest.mark.parametrize(
    ("options", "field", "message"),
    [
        *(
            (
                {"allowed_hosts": [name]},
                "allowed_hosts",
                f"allowed host {name!r} must be a host name or IP address without a scheme, port, or path, such as "
                "graph.example.com",
            )
            for name in ["https://graph.example.com", "graph.example.com:443", "*", ""]
        ),
        (
            {"host": "0.0.0.0"},
            "token",
            "host '0.0.0.0' is not a loopback address, so the server needs a token; set SELFGRAPH_MCP_TOKEN "
            "(or pass --token-file or --token)",
        ),
        ({"port": "http"}, "port", "port must be an integer from 1 to 65535, got 'http'"),
        ({"port": 70000}, "port", "port must be an integer from 1 to 65535, got 70000"),
    ],
)
def test_run_http_refuses_bad_options_before_serving(monkeypatch, tmp_path, options, field, message):
    monkeypatch.delenv("SELFGRAPH_MCP_TOKEN", raising=False)
    with pytest.raises(ValidationError) as caught:
        srv.run_http(GraphSettings(store="kuzu", uri=str(tmp_path / "g.kuzu")), **options)
    assert (caught.value.code, caught.value.field, str(caught.value).splitlines()[0]) == (
        "invalid_setting",
        field,
        message,
    )
