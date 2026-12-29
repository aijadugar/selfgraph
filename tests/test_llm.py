import asyncio
import errno
import json
import logging
import re
import sys
import threading
import time
from dataclasses import replace
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest
from helpers import empty_reply, fresh_graph, run

from selfgraph import ExtractionError, LLMConfig, SelfGraph, SQLiteStore, ValidationError
from selfgraph._ops import _require_text
from selfgraph.errors import error_reason, mask_uri, redact_urls, surface_hint
from selfgraph.extraction import chunking
from selfgraph.extraction.chunking import _chunk_by_chars, chunk_text, count_tokens
from selfgraph.extraction.extractor import LLMExtractor, _EntitiesOut, _EntityOut, _RelationsOut
from selfgraph.llm import base as llm_base
from selfgraph.llm.base import (
    _fatal,
    _require_provider,
    _retry_delay,
    _sends_temperature,
    build_embedder,
    check_llm_config,
    resolve_llm,
    summarize_error,
)
from selfgraph.models import ParsedDocument
from selfgraph.runtime import GraphSettings, _build_llm, check_settings, settings_from_env
from selfgraph.stores.falkordb import FalkorDBStore


class AuthenticationError(Exception):
    status_code = 401


class NotFoundError(Exception):
    status_code = 404


class _Attempt:
    def __init__(self, exception: Exception) -> None:
        self.exception = exception


class InstructorRetryException(Exception):
    def __init__(self, last: Exception) -> None:
        super().__init__("<failed_attempts>\n<generation number=1>")
        self.failed_attempts = [_Attempt(last)]


def test_non_retryable_errors_map_to_one_clear_message():
    config = LLMConfig(provider="gemini", model="gemini-3-flash-preview", base_url="http://x")
    auth = _fatal(AuthenticationError('{\n "error": "API key not valid"\n}'), config, "gemini/gemini-3-flash-preview")
    assert str(auth) == (
        "LLM authentication failed for provider gemini: check the API key, set by "
        "api_key in the llm config (or SELFGRAPH_LLM_API_KEY)"
    )
    missing = _fatal(InstructorRetryException(NotFoundError("404")), config, "gemini/x")
    assert "was not found for provider gemini at http://x" in str(missing)
    malformed = _fatal(ValueError("No tool calls or function call found in response"), config, "gemini/x")
    assert "did not return structured output" in str(malformed)
    missing_key = _fatal(RuntimeError("litellm.APIConnectionError: Missing Gemini API key."), config, "gemini/x")
    assert str(missing_key) == (
        "no API key for LLM provider gemini: pass api_key in the llm config (or SELFGRAPH_LLM_API_KEY), "
        "or set the provider's GEMINI_API_KEY or GOOGLE_API_KEY variable"
    )
    openai_key = RuntimeError(
        "The api_key client option must be set either by passing api_key to the client or by setting the "
        "OPENAI_API_KEY environment variable"
    )
    assert str(_fatal(openai_key, LLMConfig(provider="openai", model="gpt-4o-mini"), "openai/gpt-4o-mini")) == (
        "no API key for LLM provider openai: pass api_key in the llm config (or SELFGRAPH_LLM_API_KEY), "
        "or set the provider's OPENAI_API_KEY variable"
    )
    credentials = RuntimeError(
        "litellm.InternalServerError: InternalServerError: OpenAIException - Missing credentials. Please pass an "
        "`api_key`, `workload_identity`, `admin_api_key`, or set the `OPENAI_API_KEY` environment variable."
    )
    openai = LLMConfig(provider="openai", model="gpt-4o-mini")
    assert surface_hint(str(_fatal(credentials, openai, "openai/gpt-4o-mini"))) == (
        "no API key for LLM provider openai: pass --llm-api-key (or SELFGRAPH_LLM_API_KEY), "
        "or set the provider's OPENAI_API_KEY variable"
    )
    assert _fatal(RuntimeError("rate limited"), config, "gemini/x") is None


def test_missing_provider_key_warns_when_the_graph_opens_and_fails_at_the_call(monkeypatch, caplog):
    for name in ("ANTHROPIC_API_KEY", "OLLAMA_API_KEY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(llm_base.importlib.util, "find_spec", lambda name: object())
    message = (
        "no API key for LLM provider anthropic: pass api_key in the llm config (or SELFGRAPH_LLM_API_KEY), "
        "or set the provider's ANTHROPIC_API_KEY variable"
    )

    class MissingKey:
        async def create(self, **kwargs):
            raise RuntimeError("litellm.AuthenticationError: Missing Anthropic API Key")

    async def scenario():
        async with SelfGraph(store=SQLiteStore(":memory:"), llm=LLMConfig(provider="anthropic", model="x")) as graph:
            assert await graph.entities.get("person:nobody") is None
            graph._llm._built = SimpleNamespace(chat=SimpleNamespace(completions=MissingKey()))
            with pytest.raises(ExtractionError) as caught:
                await graph._llm.generate(system="", user="hi", output=_EntitiesOut)
            assert (caught.value.code, str(caught.value)) == ("llm_auth_failed", message)

    with caplog.at_level("WARNING", logger="selfgraph"):
        run(scenario())
    assert [r.getMessage() for r in caplog.records if r.name == "selfgraph.llm.base"] == [message]
    caplog.clear()
    with caplog.at_level("WARNING", logger="selfgraph"):
        resolve_llm(LLMConfig(provider="ollama", model="llama3"))
        resolve_llm(LLMConfig(provider="anthropic", model="x", base_url="http://gateway.test"))
        monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-test")
        resolve_llm(LLMConfig(provider="anthropic", model="x"))
    assert caplog.records == []


def test_llm_model_not_found_masks_base_url_credentials():
    config = LLMConfig(provider="openai", model="gpt-x", base_url="https://proxyuser:hunter2@llm.example/v1")
    err = _fatal(NotFoundError("not found"), config, "openai/gpt-x")
    text = str(err)
    assert "hunter2" not in text and "proxyuser" not in text
    assert "was not found for provider openai at https://***@llm.example/v1" in text


def test_llm_error_text_matches_the_typescript_sdk_exactly():
    config = LLMConfig(provider="openai", model="m", base_url="http://127.0.0.1:9")

    class Forbidden(Exception):
        status_code = 403

    class Missing(Exception):
        status_code = 404

    assert str(_fatal(Forbidden("no"), config, "openai/m")) == (
        "LLM access denied for provider openai and model 'm': check the API key, set by "
        "api_key in the llm config (or SELFGRAPH_LLM_API_KEY)"
    )
    assert str(_fatal(Missing("no"), config, "openai/m")) == (
        "LLM model 'm' was not found for provider openai at http://127.0.0.1:9: check the "
        "llm_model option (or SELFGRAPH_LLM_MODEL) and the provider"
    )


def test_summarize_error_masks_a_base_url_the_provider_quotes():
    exc = RuntimeError("APIConnectionError: request to https://u:secret@llm.example/v1/chat failed")
    summary = summarize_error(exc, "https://u:secret@llm.example/v1")
    assert "secret" not in summary and "u:secret@" not in summary
    assert "https://***@llm.example/v1" in summary


def test_1571_summarize_error_masks_credentials_without_a_configured_base_url_or_in_the_query():
    secret = "SENTINEL-SECRET-xyzzy-12345"
    bare = summarize_error(RuntimeError(f"POST https://svcuser:{secret}@proxy.example/v1/chat failed"))
    queried = summarize_error(
        RuntimeError(f"GET https://host.example/v1?key={secret}&model=m failed"),
        f"https://host.example/v1?key={secret}",
    )
    assert bare == "RuntimeError: POST https://***@proxy.example/v1/chat failed"
    assert queried == "RuntimeError: GET https://host.example/v1?key=***&model=m failed"
    assert mask_uri(f"https://host.example/v1?api_key={secret}") == "https://host.example/v1?api_key=***"
    assert mask_uri("https://host.example/v1?author=me&mode=1") == "https://host.example/v1?author=me&mode=1"
    assert (
        mask_uri("https://host.example/v1?api%5Fkey=abc&%6Bey=def") == "https://host.example/v1?api%5Fkey=***&%6Bey=***"
    )
    assert mask_uri("https://u:pa'ss@host.example/v1?key=ab'cd&m=1") == "https://***@host.example/v1?key=***&m=1"
    assert mask_uri("https://host.example/v1?auth.token=a&token[]=b&author.name=me") == (
        "https://host.example/v1?auth.token=***&token[]=***&author.name=me"
    )
    quoted = summarize_error(
        RuntimeError("POST https://u:pa'ss@host.example/v1 failed, 'https://host.example/v1?key=ab'cd'")
    )
    assert quoted == "RuntimeError: POST https://***@host.example/v1 failed, 'https://host.example/v1?key=***'"
    assert mask_uri("https://host/?%6Bey%=x") == "https://host/?%6Bey%=***"
    assert mask_uri("https://host/?key=abc;secret?more") == "https://host/?key=***"
    for text in ("https://alice:secret;key=x@host/v1", "https://u:prefix;key=suffix@host/v1"):
        assert summarize_error(RuntimeError(text)) == "RuntimeError: https://***@host/v1"
    for separator in ("?", "#"):
        text = f"https://host/{separator}key=abc://secret"
        assert summarize_error(RuntimeError(text)) == f"RuntimeError: https://host/{separator}key=***"
    for separator in (",", ";"):
        text = f"https://a/x{separator}https://u:pw@h/v1"
        assert summarize_error(RuntimeError(text)) == f"RuntimeError: https://a/x{separator}https://***@h/v1"
    started = time.perf_counter()
    assert redact_urls("a" * 100000) == "a" * 100000
    assert time.perf_counter() - started < 2
    adjacent = summarize_error(RuntimeError("'https://one/v1','https://u:secret@two/v1'"))
    assert adjacent == "RuntimeError: 'https://one/v1','https://***@two/v1'"
    for separator in ("", ")(", "]", "+"):
        adjacent = summarize_error(RuntimeError(f"'https://one/v1'{separator}'https://u:secret@two/v1'"))
        assert adjacent == f"RuntimeError: 'https://one/v1'{separator}'https://***@two/v1'"
    started = time.perf_counter()
    mask_uri("https://host/?" + "a=1;" * 40000)
    assert time.perf_counter() - started < 2
    started = time.perf_counter()
    mask_uri("#" + "?!" * 40000)
    assert time.perf_counter() - started < 2


def test_summarize_error_names_the_host_and_reason_of_a_refused_connection():
    import socket

    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    try:
        try:
            try:
                socket.create_connection(("127.0.0.1", port), timeout=5)
            except OSError:
                raise RuntimeError("Connection error.")  # noqa: B904
        except RuntimeError:
            raise RuntimeError("litellm.InternalServerError: OpenAIException - Connection error.")  # noqa: B904
    except RuntimeError as exc:
        refused = exc
    assert summarize_error(refused, f"http://127.0.0.1:{port}/v1") == f"connection refused 127.0.0.1:{port}"
    assert summarize_error(refused) == "connection refused"


def test_llm_config_errors_never_leak_the_api_key_in_a_traceback():
    import traceback

    def tb(exc: BaseException) -> str:
        return "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))

    secret = "sk-" + "s3cr3t"
    missing_model = {"provider": "openai", "api_key": secret}
    with pytest.raises(ValidationError) as caught:
        LLMConfig(**missing_model)
    assert secret not in tb(caught.value)
    bad_key = {"provider": "openai", "model": "m", "api_key": [secret]}
    with pytest.raises(ValidationError) as caught:
        LLMConfig(**bad_key)
    assert secret not in tb(caught.value)
    with pytest.raises(ValidationError) as caught:
        resolve_llm(missing_model)
    assert secret not in tb(caught.value)


def test_a_failed_call_sends_the_headers_and_keeps_none_of_them(monkeypatch):
    litellm = pytest.importorskip("litellm")
    pytest.importorskip("instructor")
    sent = []

    async def acompletion(**kwargs):
        sent.append(kwargs["extra_headers"])
        request = SimpleNamespace(headers={"X-Tok": "t0ken", "accept": "json"}, url="http://gw.test/v1")
        raise type("Refused", (Exception,), {})("refused") from _with_request(request)

    monkeypatch.setattr(litellm, "acompletion", acompletion)
    config = LLMConfig(provider="openai", model="m", api_key="k", max_retries=0, extra_headers={"x-tok": "t0ken"})
    with pytest.raises(Exception, match="refused") as caught:
        run(resolve_llm(config).generate(system="s", user="u", output=_EntityOut))
    assert sent == [{"x-tok": "t0ken"}]
    kept, err = [], caught.value
    while err is not None:
        kept.append(repr({**vars(err), "request": getattr(vars(err).get("request"), "headers", None)}))
        err = err.__cause__ or err.__context__
    assert "'X-Tok': '***'" in "".join(kept)
    assert "t0ken" not in "".join(kept)


def _with_request(request):
    exc = RuntimeError("http")
    exc.request = request
    return exc


def test_llm_config_masks_header_values_when_printed_or_dumped():
    config = LLMConfig(provider="openai", model="gpt-4o-mini", extra_headers={"Authorization": "Bearer t0ken"})
    assert all("t0ken" not in text for text in (repr(config), str(config.model_dump()), config.model_dump_json()))
    assert LLMConfig(**config.model_dump()).extra_headers["Authorization"].get_secret_value() == "Bearer t0ken"
    with pytest.raises(ValidationError) as caught:
        LLMConfig.model_validate_json(config.model_dump_json())
    message = "invalid llm config: extra_headers: the masked placeholder is not a header value; pass the real value"
    assert (str(caught.value), caught.value.field) == (message, "extra_headers")


def test_llm_config_masks_the_api_key_when_printed_dumped_or_logged(caplog, monkeypatch):
    secret = "sk-" + "s3cr3t"
    config = LLMConfig(provider="openai", model="gpt-4o-mini", api_key=secret)
    with caplog.at_level(logging.INFO):
        logging.getLogger("selfgraph.test").info("config: %s %r", config, config)
    shown = [repr(config), str(config), str(config.model_dump()), config.model_dump_json(), caplog.text]
    assert all(secret not in text for text in shown)
    assert "api_key=SecretStr('**********')" in repr(config)
    assert '"api_key":"**********"' in config.model_dump_json()
    assert LLMConfig(**config.model_dump()).api_key.get_secret_value() == secret
    with pytest.raises(ValidationError) as caught:
        LLMConfig.model_validate_json(config.model_dump_json())
    assert str(caught.value) == "invalid llm config: api_key: the masked placeholder is not a key; pass the real key"
    assert (caught.value.code, caught.value.field) == ("invalid_argument", "api_key")
    litellm = pytest.importorskip("litellm")
    sent = {}

    async def acompletion(**kwargs):
        sent.update(kwargs)
        raise RuntimeError("stop")

    monkeypatch.setattr(litellm, "acompletion", acompletion)
    llm = resolve_llm(config.model_copy(update={"max_retries": 0}))
    with pytest.raises(Exception, match="stop"):
        run(llm.generate(system="s", user="u", output=_RelationsOut))
    assert sent["api_key"] == secret


def test_litellm_is_imported_with_its_local_price_list_unless_the_user_sets_it(monkeypatch, tmp_path):
    (tmp_path / "litellm.py").write_text(
        'import os\nCOST_MAP = os.environ.get("LITELLM_LOCAL_MODEL_COST_MAP")\nprovider_list = ["fireworks"]\n'
    )
    monkeypatch.syspath_prepend(str(tmp_path))
    seen = []
    for preset in (None, "False"):
        monkeypatch.setitem(sys.modules, "litellm", None)
        monkeypatch.delitem(sys.modules, "litellm")
        if preset is None:
            monkeypatch.delenv("LITELLM_LOCAL_MODEL_COST_MAP", raising=False)
        else:
            monkeypatch.setenv("LITELLM_LOCAL_MODEL_COST_MAP", preset)
        check_llm_config(LLMConfig(provider="fireworks", model="m"))
        seen.append(sys.modules["litellm"].COST_MAP)
    assert seen == ["True", "False"]


def test_a_failed_llm_call_says_how_many_times_it_was_tried(monkeypatch):
    class Busy(Exception):
        status_code = 503

    calls = []

    async def create(**kwargs):
        calls.append(kwargs)
        raise Busy("busy")

    llm = object.__new__(llm_base._UnifiedLLMClient)
    llm._config, llm._model = LLMConfig(provider="openai", model="m", max_retries=2), "openai/m"
    llm._call_model, llm._json_schema = llm._model, False
    llm._built = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
    monkeypatch.setattr(llm_base, "_retry_delay", lambda exc, attempt: 0)
    with pytest.raises(Busy) as caught:
        run(llm.generate(system="s", user="u", output=_EntityOut))
    assert len(calls) == 3
    assert summarize_error(caught.value) == "Busy: busy (after 3 tries)"
    assert summarize_error(InstructorRetryException(Busy("busy"))) == "Busy: busy"
    Busy.status_code = 401
    with pytest.raises(ExtractionError) as refused:
        run(llm.generate(system="s", user="u", output=_EntityOut))
    assert summarize_error(refused.value).endswith(" (after 1 try)")


def test_errors_are_summarized_to_one_capped_line_and_gemini_gets_no_temperature():
    wrapped = InstructorRetryException(ValueError("\x1b[1mNo tool calls\x1b[0m\nModelResponse(...)"))
    assert summarize_error(wrapped) == "ValueError: No tool calls"
    assert len(summarize_error(RuntimeError("z" * 1000))) == 300
    assert _sends_temperature("openai/gpt-4o")
    assert not _sends_temperature("gemini/gemini-2.5-flash")
    assert not _sends_temperature("gemini/gemini-3-flash-preview")


def test_llm_config_rejects_unknown_shapes_and_keys_and_takes_a_timeout():
    class Chat:
        def chat(self) -> None: ...

    with pytest.raises(ValidationError, match="llm must be an LLMConfig"):
        resolve_llm(Chat())
    with pytest.raises(ValidationError, match="got object"):
        resolve_llm(object())
    with pytest.raises(ValidationError, match="unknown key 'apikey' in llm config; did you mean 'api_key'"):
        LLMConfig(provider="openai", model="gpt-4o-mini", apikey="k")
    with pytest.raises(ValidationError, match="unknown key 'apikey' in llm config"):
        resolve_llm({"provider": "openai", "model": "gpt-4o-mini", "apikey": "k"})
    config = LLMConfig(provider="openai", model="m")
    assert (config.timeout, config.concurrency) == (120, 4)
    with pytest.raises(ValidationError, match="invalid llm config"):
        resolve_llm({"provider": "openai"})
    for fields, message in (
        ({"provider": "openai"}, "invalid llm config: model: field required"),
        ({"provider": "openai", "model": "m", "timeout": -1}, "invalid llm config: timeout: must be > 0"),
        ({"provider": "openai", "model": "m", "concurrency": 0}, "invalid llm config: concurrency: must be >= 1"),
        ({"provider": "anthropic", "model": "gemini/x"}, "provider 'anthropic' conflicts with model prefix 'gemini'"),
    ):
        with pytest.raises(ValidationError) as exc:
            LLMConfig(**fields)
        assert str(exc.value) == message


@pytest.mark.parametrize(
    ("provider", "known", "suggestion"),
    [
        ("nonesuch", ["anthropic", "gemini", "ollama", "openai"], None),
        ("opnai", ["anthropic", "gemini", "ollama", "openai"], "openai"),
        ("nope", ["poe", "openai"], None),
        ("poex", ["poe", "openai"], "poe"),
    ],
)
def test_unknown_llm_provider_suggests_only_within_one_edit(provider, known, suggestion):
    _require_provider("OpenAI", known)
    with pytest.raises(
        ValidationError, match=f"^unknown LLM provider '{provider}': use a supported provider, such as anthropic, "
    ) as exc:
        _require_provider(provider, known)
    if suggestion is None:
        assert "did you mean" not in str(exc.value)
    else:
        assert str(exc.value).endswith(f"did you mean '{suggestion}'?")


def test_empty_and_wrongly_typed_text_have_distinct_messages():
    with pytest.raises(ValidationError, match="^namespace cannot be empty$"):
        _require_text("namespace", "  ")
    with pytest.raises(ValidationError, match="^namespace must be a string, got number$"):
        _require_text("namespace", 5)


def test_chunk_text_validates_sizes_defaults_the_overlap_and_splits_on_word_boundaries():
    for kwargs in ({"max_tokens": 0}, {"overlap_tokens": -1}, {"max_tokens": 8, "overlap_tokens": 8}):
        with pytest.raises(ValidationError):
            chunk_text("some text", **kwargs)
    text = "alpha beta gamma delta epsilon zeta eta theta iota kappa " * 20
    assert chunk_text(text, max_tokens=16) == chunk_text(text, max_tokens=16, overlap_tokens=4)
    assert chunk_text(text, max_tokens=1)
    long = text * 20
    assert chunk_text(long, max_tokens=400) == chunk_text(long, max_tokens=400, overlap_tokens=64)
    assert chunk_text(long, max_tokens=400) != chunk_text(long, max_tokens=400, overlap_tokens=100)
    chunks = _chunk_by_chars(text, size=40, overlap=12)
    assert len(chunks) > 1
    for chunk in chunks:
        assert chunk.start_offset == 0 or text[chunk.start_offset - 1] == " "
        assert chunk.end_offset == len(text) or text[chunk.end_offset] == " "
        assert len(chunk.text) <= 40


def test_character_chunks_keep_a_word_that_fits_after_leading_whitespace():
    assert [c.text for c in _chunk_by_chars("\nSupercalifragilistic rest", size=20, overlap=0)] == [
        "Supercalifragilistic",
        "rest",
    ]
    assert [c.text for c in _chunk_by_chars(" aaaaaaaa ", size=9, overlap=0)] == ["aaaaaaaa "]
    for text, size in (("\nSupercalifragilistic rest", 20), (" abcdefghij klm", 8), (" aaaaaaaa ", 8)):
        assert all(len(c.text) <= size for c in _chunk_by_chars(text, size=size, overlap=0))


def test_a_tiktoken_that_cannot_load_its_encoding_warns_once_and_falls_back(monkeypatch, caplog):
    tiktoken = pytest.importorskip("tiktoken")

    def offline(name):
        raise ConnectionError("Failed to resolve 'openaipublic.blob.core.windows.net'")

    monkeypatch.setattr(tiktoken, "get_encoding", offline)
    monkeypatch.setattr(chunking._ENCODER, "encoder", None)
    monkeypatch.setattr(chunking._ENCODER, "ready", False)
    with caplog.at_level("WARNING", logger="selfgraph"):
        assert chunking.count_tokens("hello world, again") == 4
        assert chunking.count_tokens("hello") == 1
    warnings = [r.getMessage() for r in caplog.records if "cl100k_base" in r.getMessage()]
    assert len(warnings) == 1
    assert "Failed to resolve 'openaipublic.blob.core.windows.net'" in warnings[0]


def test_token_chunks_are_exact_slices_when_a_token_splits_a_character():
    text = "भारत एक विशाल देश है। 東京は日本の首都です。 Launch 🚀🎉 day, 👩‍💻 café. " * 12
    for max_tokens, overlap in ((50, 10), (7, 0), (1, 0)):
        chunks = chunk_text(text, max_tokens=max_tokens, overlap_tokens=overlap)
        assert chunks
        for chunk in chunks:
            assert chunk.text == text[chunk.start_offset : chunk.end_offset]
            assert "�" not in chunk.text
        assert chunks[0].start_offset == 0
        assert chunks[-1].end_offset >= len(text.rstrip())
        for a, b in zip(chunks, chunks[1:], strict=False):
            assert not text[a.end_offset : b.start_offset].strip()


def test_token_chunks_end_on_the_token_edge_after_a_literal_replacement_character():
    pytest.importorskip("tiktoken")
    chunks = chunk_text(" \ufffd" * 50, max_tokens=4, overlap_tokens=1)
    assert [c.start_offset for c in chunks] == list(range(0, 97, 6))
    assert [c.text for c in chunks] == [" \ufffd" * 4] * 16 + [" \ufffd" * 2]


def test_a_nel_or_byte_order_mark_counts_and_chunks_as_a_space():
    pytest.importorskip("tiktoken")
    issue = {
        "Line one \x85Line two": (5, [(0, 9), (9, 18)]),
        "End of first file. \ufeffSecond file starts here.": (11, [(0, 12), (12, 19), (19, 38), (38, 44)]),
        " \x85!": (2, [(0, 3)]),
        " \ufeff!": (2, [(0, 3)]),
    }
    for text, (tokens, offsets) in issue.items():
        assert count_tokens(text) == tokens
        chunks = chunk_text(text, max_tokens=3, overlap_tokens=0)
        assert [(c.start_offset, c.end_offset) for c in chunks] == offsets
        assert [c.text for c in chunks] == [text[start:end] for start, end in offsets]
    for text in (
        "\ufeffBOM at the start",
        "after a newline\n\ufeffBOM",
        "NEL\x85without a space",
        "a \x85\x85 b \ufeff c",
    ):
        spaced = text.replace("\x85", " ").replace("\ufeff", " ")
        assert count_tokens(text) == count_tokens(spaced)
        assert chunk_text(text, max_tokens=2, overlap_tokens=0) == [
            replace(c, text=text[c.start_offset : c.end_offset])
            for c in chunk_text(spaced, max_tokens=2, overlap_tokens=0)
        ]


def test_token_chunking_and_counting_read_special_tokens_as_text():
    text = "Models end a sample with <|endoftext|> and fill code with <|fim_prefix|>."
    assert count_tokens(text) > 0
    assert "".join(chunk.text for chunk in chunk_text(text, max_tokens=4, overlap_tokens=0)) == text


def test_error_reasons_fill_empty_messages_and_strip_driver_boilerplate():
    try:
        try:
            raise ConnectionRefusedError(errno.ECONNREFUSED, "Connection refused")
        except OSError as inner:
            raise RuntimeError("Cannot connect to API: ") from inner
    except RuntimeError as exc:
        assert error_reason(exc) == "Cannot connect to API: connection refused"
    assert error_reason(RuntimeError("Socket closed unexpectedly..")) == "Socket closed unexpectedly"
    assert error_reason(RuntimeError("")) == "RuntimeError"
    boilerplate = (
        "Connection Failed. Please ensure that your database is listening on the correct host and port and that you "
        "have enabled encryption if required. Note that the default encryption setting has changed in Neo4j 4.0. "
        "See the docs for more information. Failed to establish encrypted connection"
    )
    assert error_reason(RuntimeError(f"[ConnectionResetError] {boilerplate}")) == (
        "[ConnectionResetError] Failed to establish encrypted connection"
    )
    js = (
        "Failed to connect to server. Please ensure that your database is listening on the correct host and port and "
        "that you have compatible encryption settings both on Neo4j server and driver. Note that the default "
        "encryption setting has changed in Neo4j 4.0. Caused by: socket disconnected"
    )
    assert error_reason(RuntimeError(js)) == "Failed to connect to server. Caused by: socket disconnected"


def test_falkordb_store_rejects_unknown_options():
    pytest.importorskip("falkordb")
    with pytest.raises(ValidationError, match="unknown option 'graphName' for FalkorDBStore; did you mean 'graph'"):
        FalkorDBStore("localhost", 6379, graphName="g")
    FalkorDBStore("localhost", 6379, graph="g", socket_timeout=5)


def test_settings_build_the_llm_config():
    assert _build_llm(GraphSettings(llm_model="gemini/gemini-3.7-flash")).provider == "gemini"
    with pytest.raises(ValidationError, match="provider-prefixed model"):
        _build_llm(GraphSettings(llm_model="gpt-4o-mini"))
    assert _build_llm(GraphSettings(llm_provider="gemini", llm_model="google/x")).model == "google/x"
    assert _build_llm(GraphSettings(llm_provider="openrouter", llm_model="anthropic/claude")).provider == "openrouter"
    assert _build_llm(GraphSettings(llm_provider="openai", llm_model="anthropic/x", llm_base_url="http://h")).model
    assert _build_llm(GraphSettings(llm_provider="openai", llm_model="meta-llama/x")).model == "meta-llama/x"
    defaults = _build_llm(GraphSettings(llm_model="openai/m"))
    assert (defaults.timeout, defaults.concurrency) == (120, 4)
    tuned = _build_llm(GraphSettings(llm_model="openai/m", llm_timeout="30", llm_concurrency=" 7 "))
    assert (tuned.timeout, tuned.concurrency) == (30, 7)
    with pytest.raises(ValidationError, match="llm_timeout must be a positive number of seconds"):
        _build_llm(GraphSettings(llm_model="openai/m", llm_timeout="soon"))


def test_llm_max_tokens_is_checked_the_same_on_config_settings_and_tasks():
    assert LLMConfig(provider="openai", model="m").max_tokens is None
    assert _build_llm(GraphSettings(llm_model="openai/m", llm_max_tokens=" 300 ")).max_tokens == 300
    for value in (0, -1, True, "5", 2.0, 2**53):
        with pytest.raises(ValidationError) as caught:
            LLMConfig(provider="openai", model="m", max_tokens=value)
        assert (caught.value.code, caught.value.field) == ("invalid_argument", "max_tokens")
    with pytest.raises(ValidationError, match="llm_max_tokens must be a positive integer, got '0'"):
        check_settings(GraphSettings(llm_max_tokens="0"))
    assert check_settings(GraphSettings(llm_tasks='{"entities":{"max_tokens":4000}}')).llm_tasks == {
        "entities": {"max_tokens": 4000}
    }
    for task in ('{"entities":{"max_tokens":0}}', '{"relations":{"max_tokens":true}}', '{"seeds":{"max_tokens":5}}'):
        with pytest.raises(ValidationError, match="must be an object with optional enabled") as caught:
            check_settings(GraphSettings(llm_tasks=task))
        assert caught.value.code == "invalid_setting"


def test_every_llm_call_sends_max_tokens_and_a_cut_off_reply_names_it(monkeypatch):
    pytest.importorskip("instructor")
    litellm = pytest.importorskip("litellm")
    sent = []

    async def acompletion(**kwargs):
        sent.append(kwargs["max_tokens"])
        function = {"name": "_RelationsOut", "arguments": '{"relations": [{"from_entity": "Ann"'}
        message = {"role": "assistant", "tool_calls": [{"id": "t1", "type": "function", "function": function}]}
        return litellm.ModelResponse(choices=[{"index": 0, "message": message, "finish_reason": "length"}])

    monkeypatch.setattr(litellm, "acompletion", acompletion)
    for limit, shown in ((None, 8192), (50, 50)):
        config = LLMConfig(provider="openai", model="gpt-4o-mini", api_key="sk-test", max_retries=2, max_tokens=limit)
        with pytest.raises(ExtractionError) as caught:
            run(resolve_llm(config).generate(system="s", user="u", output=_RelationsOut))
        assert caught.value.code == "invalid_llm_output"
        assert str(caught.value) == (
            f"LLM model 'gpt-4o-mini' stopped at max_tokens {shown} before finishing its reply; raise max_tokens "
            "in the LLM config or llm_tasks, or pass the llm_max_tokens option (or SELFGRAPH_LLM_MAX_TOKENS)"
        )
    assert sent == [8192, 50]


LLM_TIMEOUTS = [("30", 30.0), (" 1.5 ", 1.5), ("+2", 2.0), (".5", 0.5), ("5.", 5.0), ("1e1", 10.0), ("1E+1", 10.0)]
LLM_CONCURRENCIES = [
    ("7", 7),
    (" 7 ", 7),
    ("+7", 7),
    ("007", 7),
    ("9007199254740991", 9007199254740991),
    ("0" * 5000 + "5", 5),
]
BAD_LLM_TIMEOUTS = [
    "1_0",
    "\u0665",
    "\uff15",
    "0x10",
    "0b1",
    "0o7",
    "inf",
    "nan",
    "-5",
    "--5",
    "0",
    "1 0",
    "soon",
    "1e400",
    "1e-400",
]
BAD_LLM_CONCURRENCIES = [
    "++5",
    "+",
    "-1",
    "0",
    "\u0665",
    "\uff15",
    "99999999999999999999",
    "9007199254740992",
    "1_0",
    "5.0",
    "1e3",
    "0x10",
    "x",
]


def test_llm_settings_accept_a_plain_ascii_number_and_integer():
    for value, seconds in LLM_TIMEOUTS:
        settings = GraphSettings(llm_model="openai/m", llm_timeout=value)
        check_settings(settings)
        assert _build_llm(settings).timeout == seconds
    for value, count in LLM_CONCURRENCIES:
        settings = GraphSettings(llm_model="openai/m", llm_concurrency=value)
        check_settings(settings)
        assert _build_llm(settings).concurrency == count


def test_bad_llm_settings_raise_invalid_setting_from_every_entry_point(monkeypatch):
    cases = [("llm_timeout", v) for v in BAD_LLM_TIMEOUTS] + [("llm_concurrency", v) for v in BAD_LLM_CONCURRENCIES]
    for setting, value in cases:
        kind = "a positive number of seconds" if setting == "llm_timeout" else "a positive integer"
        message = f"{setting} must be {kind}, got {value!r} (from SELFGRAPH_{setting.upper()})"
        monkeypatch.setenv(f"SELFGRAPH_{setting.upper()}", value)
        for call in (
            partial(check_settings, GraphSettings(**{setting: value})),
            partial(check_settings, settings_from_env()),
            partial(SelfGraph.connect, store="kuzu", **{setting: value}),
        ):
            with pytest.raises(ValidationError) as caught:
                call()
            assert (caught.value.code, caught.value.field, str(caught.value)) == ("invalid_setting", setting, message)
        monkeypatch.delenv(f"SELFGRAPH_{setting.upper()}")


def test_non_text_llm_timeouts_that_are_not_finite_positive_numbers_raise_invalid_setting():
    for value in (True, 10**400, float("nan"), float("inf"), -1.5, 0):
        with pytest.raises(ValidationError) as caught:
            check_settings(GraphSettings(llm_timeout=value))
        assert (caught.value.code, caught.value.field) == ("invalid_setting", "llm_timeout")


def test_a_provider_prefix_conflict_from_settings_names_llm_provider(monkeypatch, capsys):
    from selfgraph import SelfGraph
    from selfgraph.cli import main

    message = (
        "llm_provider 'openai' conflicts with model prefix 'anthropic'; "
        "pass the llm_provider option (or SELFGRAPH_LLM_PROVIDER) matching the model"
    )
    with pytest.raises(ValidationError) as built:
        _build_llm(GraphSettings(llm_provider="openai", llm_model="anthropic/claude"))
    with pytest.raises(ValidationError) as connected:
        SelfGraph.connect(store="kuzu", llm_provider="openai", llm_model="anthropic/claude")
    for exc in (built, connected):
        assert (exc.value.code, exc.value.field, str(exc.value)) == ("invalid_setting", "llm_provider", message)
    monkeypatch.setenv("SELFGRAPH_LLM_PROVIDER", "openai")
    monkeypatch.setenv("SELFGRAPH_LLM_MODEL", "anthropic/claude")
    assert main(["version"]) == 2
    err = capsys.readouterr().err
    assert "pass --llm-provider (or SELFGRAPH_LLM_PROVIDER) matching the model" in err
    assert "field: llm_provider\n" in err
    with pytest.raises(ValidationError) as direct:
        LLMConfig(provider="openai", model="anthropic/claude")
    assert (direct.value.field, str(direct.value)) == (
        "provider",
        "provider 'openai' conflicts with model prefix 'anthropic'",
    )


def test_chunks_extract_concurrently_up_to_the_setting_and_merge_in_order():
    class Gauge:
        def __init__(self, concurrency):
            self.concurrency, self.active, self.peak = concurrency, 0, 0

        async def generate(self, *, system, user, output):
            self.active += 1
            self.peak = max(self.peak, self.active)
            await asyncio.sleep(0.01)
            self.active -= 1
            if output is _EntitiesOut:
                await asyncio.sleep(0.03 if "Chunk0" in user else 0)
                return _EntitiesOut(entities=[_EntityOut(type="Word", name=re.search(r"Chunk\d+", user).group(0))])
            return empty_reply(output)

    text = " ".join(f"Chunk{i} filler words here. " * 300 for i in range(6))
    document = ParsedDocument(text=text, media_type="text/plain")
    orders = []
    for concurrency, peak in ((1, 4), (2, 8)):
        llm = Gauge(concurrency)
        orders.append([e.name for e in run(LLMExtractor(llm).extract(document)).entities])
        assert llm.peak == peak
    assert orders[0] == orders[1] == [f"Chunk{i}" for i in range(6)]


@pytest.mark.parametrize("wrapped", [False, True])
def test_reply_quoting_invalid_api_key_is_not_an_auth_failure(wrapped):
    config = LLMConfig(provider="openai", model="m")
    exc = ValueError('Could not parse model reply: "invalid API key"')
    error = InstructorRetryException(exc) if wrapped else exc
    assert _fatal(error, config, "openai/m") is None
    auth = _fatal(AuthenticationError("unauthorized"), config, "openai/m")
    assert auth.code == "llm_auth_failed"
    assert str(auth) == (
        "LLM authentication failed for provider openai: check the API key, set by "
        "api_key in the llm config (or SELFGRAPH_LLM_API_KEY)"
    )


class _RateLimited(Exception):
    def __init__(self, status: int, headers: dict[str, str]) -> None:
        super().__init__("slow down")
        self.status_code = status
        self.litellm_response_headers = headers


@pytest.mark.parametrize(
    ("status", "headers", "attempt", "wait"),
    [
        (429, {"Retry-After": "7"}, 0, 7.0),
        (503, {"retry-after-ms": "250"}, 0, 0.25),
        (429, {"retry-after": "Wed, 21 Oct 2015 07:28:00 GMT"}, 0, 2.0),
        (500, {"retry-after": "600"}, 1, 4.0),
        (502, {}, 2, 8.0),
        (400, {"retry-after": "1"}, 0, None),
        (409, {}, 0, 2.0),
        (408, {"retry-after": "1"}, 0, 1.0),
        (408, {}, 0, None),
    ],
)
def test_853_retry_delay_honours_retry_after_and_backs_off(status, headers, attempt, wait):
    exc = InstructorRetryException(_RateLimited(status, headers))
    assert _retry_delay(exc, attempt) == wait


@pytest.mark.parametrize(
    ("provider", "model", "status"),
    [
        ("anthropic", "claude-sonnet-4-5", 429),
        ("anthropic", "claude-sonnet-4-5", 503),
        ("gemini", "gemini-2.5-flash", 429),
        ("gemini", "gemini-2.5-flash", 500),
        ("openai", "gpt-4o", 429),
        ("anthropic", "claude-sonnet-4-5", 408),
        ("anthropic", "claude-sonnet-4-5", 409),
        ("gemini", "gemini-2.5-flash", 408),
        ("gemini", "gemini-2.5-flash", 409),
        ("openai", "gpt-4o", 408),
        ("openai", "gpt-4o", 409),
    ],
)
def test_853_rate_limits_and_server_errors_are_retried_for_every_provider(monkeypatch, provider, model, status):
    pytest.importorskip("instructor")
    pytest.importorskip("litellm")
    hits: list[int] = []
    waits: list[float | None] = []

    def recorded(exc: BaseException, attempt: int) -> float | None:
        waits.append(_retry_delay(exc, attempt))
        return waits[-1]

    monkeypatch.setattr(llm_base, "_retry_delay", recorded)

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("content-length", 0)))
            hits.append(1)
            body = b'{"error":{"message":"slow down"}}'
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("retry-after-ms", "50")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}"
    config = LLMConfig(provider=provider, model=model, api_key="fake", base_url=base, max_retries=3, timeout=10)
    try:
        with pytest.raises(Exception, match="slow down"):
            run(resolve_llm(config).generate(system="s", user="u", output=_EntityOut))
    finally:
        server.shutdown()
        server.server_close()
    assert len(hits) == 4
    assert waits == [0.05, 0.05, 0.05]


def _holds(value: object, secret: str, seen: set[int]) -> bool:
    """Report whether a value, its attributes, items, or exception chain holds a secret string.

    @param value (object): the value to search.
    @param secret (str): the secret.
    @param seen (set[int]): ids already searched.
    @return (bool): True when the secret is found.
    """
    if id(value) in seen:
        return False
    seen.add(id(value))
    if isinstance(value, (str, bytes)):
        return secret in (value if isinstance(value, str) else value.decode("latin-1"))
    if isinstance(value, dict):
        return any(_holds(v, secret, seen) for v in value.values())
    if isinstance(value, (list, tuple, set)):
        return any(_holds(v, secret, seen) for v in value)
    if isinstance(value, (int, float, type)) or value is None:
        return False
    parts = [*getattr(value, "__dict__", {}).values()]
    parts += [getattr(value, name, None) for cls in type(value).__mro__ for name in getattr(cls, "__slots__", ())]
    if isinstance(value, BaseException):
        parts += [value.__cause__, value.__context__, *value.args]
    return any(_holds(v, secret, seen) for v in parts)


@pytest.mark.parametrize(
    ("call", "status", "raised"),
    [("generate", 401, ExtractionError), ("generate", 500, Exception), ("embed", 401, ExtractionError)],
)
def test_llm_errors_do_not_hold_the_api_key(call, status, raised):
    pytest.importorskip("instructor")
    pytest.importorskip("litellm")
    secret = "sk-" + "s3cr3t"
    sent: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("content-length", 0)))
            sent.append(self.headers.get("authorization", ""))
            body = b'{"error":{"message":"nope"}}'
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}"
    config = LLMConfig(provider="openai", model="m", api_key=secret, base_url=base, max_retries=0, timeout=10)
    try:
        with pytest.raises(raised) as caught:
            if call == "generate":
                run(resolve_llm(config).generate(system="s", user="u", output=_EntityOut))
            else:
                run(build_embedder(config).embed(["x"]))
    finally:
        server.shutdown()
        server.server_close()
    assert sent == [f"Bearer {secret}"]
    assert not _holds(caught.value, secret, set())


@pytest.mark.parametrize("provider", ["anthropic", "openai"])
def test_853_client_side_timeout_is_not_retried(provider):
    pytest.importorskip("instructor")
    pytest.importorskip("litellm")
    hits: list[int] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            time.sleep(1)

        def log_message(self, *args: object) -> None:
            pass

    class CountingServer(ThreadingHTTPServer):
        def verify_request(self, request, client_address) -> bool:
            hits.append(1)
            return True

    server = CountingServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}"
    config = LLMConfig(provider=provider, model="m", api_key="fake", base_url=base, max_retries=3, timeout=0.2)
    try:
        with pytest.raises(Exception, match="Timeout"):
            run(resolve_llm(config).generate(system="s", user="u", output=_EntityOut))
        deadline = time.monotonic() + 10
        while not hits and time.monotonic() < deadline:
            time.sleep(0.01)
    finally:
        server.shutdown()
        server.server_close()
    assert len(hits) == 1


def _fake_anthropic(monkeypatch, reply: dict) -> tuple[list[dict], list[str]]:
    pytest.importorskip("instructor")
    httpx = pytest.importorskip("httpx")
    http_handler = pytest.importorskip("litellm.llms.custom_httpx.http_handler")
    common_utils = pytest.importorskip("litellm.llms.anthropic.common_utils")
    if not hasattr(common_utils.AnthropicModelInfo, "forced_tool_use_unsupported"):
        pytest.skip("this litellm has no forced tool use flag")
    sent, warnings = [], []

    async def post(self, url, data=None, **kwargs):
        body = json.loads(data) if data is not None else kwargs["json"]
        sent.append(body)
        content = [{"type": "tool_use", "id": "t1", "name": body["tools"][0]["name"], "input": reply}]
        usage = {"input_tokens": 1, "output_tokens": 1}
        message = {"id": "m1", "type": "message", "role": "assistant", "model": body["model"], "content": content}
        message |= {"stop_reason": "tool_use", "usage": usage}
        return httpx.Response(200, json=message, request=httpx.Request("POST", url))

    monkeypatch.setattr(http_handler.AsyncHTTPHandler, "post", post)
    handler = logging.Handler(logging.WARNING)
    handler.emit = lambda record: warnings.append(record.getMessage())
    logger = logging.getLogger("LiteLLM")
    monkeypatch.setattr(logger, "disabled", False)
    monkeypatch.setattr(logger, "handlers", [*logger.handlers, handler])
    return sent, warnings


def test_models_that_reject_a_forced_tool_get_auto_tool_choice_without_a_litellm_warning(monkeypatch):
    relation = {"from_entity": "Soham", "type": "KNOWS", "to_entity": "Vyom", "properties": {"since": "2020"}}
    sent, warnings = _fake_anthropic(monkeypatch, {"relations": [relation]})
    for model in ("claude-sonnet-5-5", "claude-opus-5-5", "claude-sonnet-4-5"):
        llm = resolve_llm(LLMConfig(provider="anthropic", model=model, api_key="sk-test", max_retries=0))
        out = run(llm.generate(system="s", user="u", output=_RelationsOut))
        assert [r.model_dump(exclude={"type", "event_time"}) for r in out.relations] == [
            {"from_entity": "Soham", "to_entity": "Vyom", "properties": {"since": "2020"}}
        ]
    assert [w for w in warnings if "tool_choice" in w] == []
    assert [body["tool_choice"] for body in sent] == [
        {"type": "auto"},
        {"type": "auto"},
        {"type": "tool", "name": "RelationsOut"},
    ]
    litellm = pytest.importorskip("litellm")

    async def acompletion(**kwargs):
        reply = json.dumps({"relations": [relation]})
        if kwargs["model"].startswith("openai/"):
            assert kwargs["response_format"]["type"] == "json_schema" and "tools" not in kwargs
            message = {"role": "assistant", "content": reply}
            return litellm.ModelResponse(choices=[{"index": 0, "message": message, "finish_reason": "stop"}])
        assert kwargs["tool_choice"] == {"type": "function", "function": {"name": "RelationsOut"}}
        function = {"name": "RelationsOut", "arguments": reply}
        message = {"role": "assistant", "tool_calls": [{"id": "t1", "type": "function", "function": function}]}
        return litellm.ModelResponse(choices=[{"index": 0, "message": message, "finish_reason": "tool_calls"}])

    monkeypatch.setattr(litellm, "acompletion", acompletion)
    for provider, model in (
        ("openai", "claude-sonnet-5-5"),
        ("openai", "openai/claude-sonnet-5-5"),
        ("openai", "claude-opus-5-5"),
        ("openai", "anthropic/claude-sonnet-5-5"),
        ("openrouter", "anthropic/claude-sonnet-5-5"),
    ):
        llm = resolve_llm(
            LLMConfig(
                provider=provider,
                model=model,
                base_url="https://gateway.example/v1",
                api_key="sk-test",
                max_retries=0,
            )
        )
        assert run(llm.generate(system="s", user="u", output=_RelationsOut)).model_dump() == out.model_dump()


def test_a_reply_without_the_pass_list_is_retried_and_fails_extraction(monkeypatch):
    pytest.importorskip("instructor")
    litellm = pytest.importorskip("litellm")
    calls: list[str] = []

    async def acompletion(**kwargs):
        name = kwargs["tools"][0]["function"]["name"]
        calls.append(name)
        function = {"name": name, "arguments": json.dumps({"items": [{"type": "Person", "name": "Ann"}]})}
        message = {"role": "assistant", "tool_calls": [{"id": "t1", "type": "function", "function": function}]}
        return litellm.ModelResponse(choices=[{"index": 0, "message": message, "finish_reason": "tool_calls"}])

    monkeypatch.setattr(litellm, "acompletion", acompletion)
    llm = resolve_llm(LLMConfig(provider="openai", model="gpt-4o-mini", api_key="sk-test", max_retries=1))
    document = ParsedDocument(text="Ann works at Acme.", media_type="text/plain")
    with pytest.raises(ExtractionError) as caught:
        run(LLMExtractor(llm).extract(document))
    assert caught.value.code == "extraction_failed"
    assert str(caught.value).startswith(
        "extraction failed for the whole input (4 of 4 LLM calls failed); first: entities extraction failed on chunk 0:"
    )
    assert sorted(calls) == sorted(["EntitiesOut", "RelationsOut", "PreferencesOut", "DecisionsOut"] * 2)


def test_promoted_preference_keeps_endpoint_type_disambiguation():
    class LLM:
        async def generate(self, *, system, user, output):
            kind = next(iter(output.model_fields))
            if kind == "entities":
                return {
                    kind: [
                        {"type": "Person", "name": "Sam"},
                        {"type": "Company", "name": "Sam"},
                        {"type": "Language", "name": "Python"},
                        {"type": "Animal", "name": "Python"},
                        {"type": "Language", "name": "Java"},
                        {"type": "Coffee", "name": "Java"},
                    ]
                }
            if kind == "relations":
                return {
                    kind: [
                        {"from_name": "Sam", "type": "PREFERS", "to_name": "Python"},
                        {"from_name": "Sam", "type": "AVOIDS", "to_name": "Java"},
                    ]
                }
            return {kind: []}

    schema = {
        "entities": [
            {"name": "Person"},
            {"name": "Company"},
            {"name": "Language"},
            {"name": "Animal"},
            {"name": "Coffee"},
        ],
        "relations": [
            {"type": "PREFERS", "from": {"types": ["Person"]}, "to": {"types": ["Language"]}},
            {"type": "AVOIDS", "from": {"types": ["Person"]}, "to": {"types": ["Language"]}},
        ],
    }
    typed = fresh_graph("promoted-pref-types", llm=LLM(), resolver="exact", schema=schema)
    typed_result = run(typed.insert.text("Sam prefers Python and avoids Java."))
    assert typed_result.relations == []
    assert [(p.subject_entity, p.stance, p.key, p.value_entity) for p in typed_result.preferences] == [
        ("person:sam", "preference", "language", "language:python"),
        ("person:sam", "disinterest", "language", "language:java"),
    ]
    assert typed_result.warnings == []

    untyped = fresh_graph("promoted-pref-untyped", llm=LLM(), resolver="exact")
    untyped_result = run(untyped.insert.text("Sam prefers Python and avoids Java."))
    assert untyped_result.relations == []
    assert untyped_result.preferences == []
    assert [w.code for w in untyped_result.warnings] == ["extraction_partial_failure"] * 4


def test_one_base_url_reaches_the_same_endpoint_as_typescript_with_the_schema_and_extras(monkeypatch):
    pytest.importorskip("instructor")
    litellm = pytest.importorskip("litellm")
    sent = []

    async def acompletion(**kwargs):
        sent.append(kwargs)
        raise RuntimeError("stop")

    monkeypatch.setattr(litellm, "acompletion", acompletion)
    extras = {"extra_headers": {"x-tenant": "acme"}, "extra_body": {"route": "eu"}}
    for provider, model, base_url in (
        ("ollama", "llama3.1", "http://box.test:11434/v1"),
        ("anthropic", "claude-sonnet-4-5", "http://gw.test/v1/"),
        ("openai", "gpt-4o", "http://gw.test/v1"),
        ("acme", "llama", "http://gw.test/v1"),
    ):
        config = LLMConfig(provider=provider, model=model, base_url=base_url, api_key="k", max_retries=0, **extras)
        with pytest.raises(Exception, match="stop"):
            run(resolve_llm(config).generate(system="s", user="u", output=_RelationsOut))
    assert [
        (s["model"], s["api_base"], s.get("response_format", {}).get("type"), s["extra_headers"], s["extra_body"])
        for s in sent
    ] == [
        ("ollama/llama3.1", "http://box.test:11434", None, {"x-tenant": "acme"}, {"route": "eu"}),
        ("anthropic/claude-sonnet-4-5", "http://gw.test", None, {"x-tenant": "acme"}, {"route": "eu"}),
        ("openai/gpt-4o", "http://gw.test/v1", "json_schema", {"x-tenant": "acme"}, {"route": "eu"}),
        ("hosted_vllm/llama", "http://gw.test/v1", "json_schema", {"x-tenant": "acme"}, {"route": "eu"}),
    ]
    assert "from_entity" in json.dumps(sent[3]["response_format"])


def test_a_rate_limited_or_overloaded_provider_is_retryable():
    class Busy(Exception):
        def __init__(self, status_code: int, provider_status_code: int | None = None) -> None:
            """A provider error with an HTTP status.

            @param status_code (int): the status.
            @param provider_status_code (int | None): what the provider answered, when litellm reports another one.
            """
            super().__init__(f"provider answered {status_code}")
            self.status_code = status_code
            self.provider_status_code = provider_status_code

    class LLM:
        def __init__(self, error: Exception) -> None:
            """A client whose every call fails.

            @param error (Exception): the error each call raises.
            """
            self.error = error

        async def generate(self, *, system, user, output):
            raise self.error

    for error, code, retryable in (
        (Busy(429), "llm_rate_limited", True),
        (InstructorRetryException(Busy(503)), "llm_rate_limited", True),
        (Busy(500), "extraction_failed", False),
        (Busy(500, 529), "llm_rate_limited", True),
    ):
        with pytest.raises(ExtractionError) as caught:
            run(fresh_graph("busy", llm=LLM(error)).insert.text("Ann works at Acme."))
        assert (caught.value.code, caught.value.retryable) == (code, retryable)
        assert str(caught.value).startswith("extraction failed for the whole input (4 of 4 LLM calls failed)")


def test_requests_per_minute_spaces_out_the_requests_of_a_client(monkeypatch):
    pytest.importorskip("instructor")
    litellm = pytest.importorskip("litellm")
    waits = []

    async def acompletion(**kwargs):
        function = {"name": "RelationsOut", "arguments": '{"relations": []}'}
        message = {"role": "assistant", "tool_calls": [{"id": "t1", "type": "function", "function": function}]}
        return litellm.ModelResponse(choices=[{"index": 0, "message": message, "finish_reason": "tool_calls"}])

    async def sleep(seconds):
        waits.append(seconds)

    monkeypatch.setattr(litellm, "acompletion", acompletion)
    monkeypatch.setattr(llm_base.time, "monotonic", lambda: 100.0)
    monkeypatch.setattr(llm_base.asyncio, "sleep", sleep)
    llm = resolve_llm(_build_llm(GraphSettings(llm_model="openai/gpt-4o-mini", llm_requests_per_minute="30")))
    for _ in range(3):
        run(llm.generate(system="s", user="u", output=_RelationsOut))
    assert waits == [2.0, 4.0]


def test_max_retries_and_requests_per_minute_are_settings():
    config = _build_llm(GraphSettings(llm_model="openai/m", llm_max_retries="0", llm_requests_per_minute=" 30 "))
    assert (config.max_retries, config.requests_per_minute) == (0, 30)
    assert _build_llm(GraphSettings(llm_model="openai/m")).max_retries == 3
    for name, value, kind in (("llm_max_retries", "-1", "non-negative"), ("llm_requests_per_minute", "0", "positive")):
        with pytest.raises(ValidationError) as caught:
            check_settings(GraphSettings(**{name: value}))
        assert str(caught.value) == f"{name} must be a {kind} integer, got {value!r}"
        assert (caught.value.code, caught.value.field) == ("invalid_setting", name)
