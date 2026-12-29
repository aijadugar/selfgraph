# Providers and self-hosted gateways

Pass a `Provider` to the `SelfGraph` constructor to use one object for
structured generation, embedding, and reranking. Both SDKs export the protocol
and its retrieval output types.

| Method | Result |
|--------|--------|
| `generate(system=, user=, output=)` in Python, `generate({ system, user, output })` in TypeScript | A result matching the Pydantic model or Zod schema supplied as `output`. Use the supplied model or schema to validate the gateway's reply. |
| `embed(texts)` | `EmbeddingVectors`, one numeric vector per text, in input order and with a common dimension. |
| `rerank(query, texts)` | `RerankScores`, one finite number per text, in input order. SelfGraph ranks higher scores first. |

All three methods are async. `provider` supplies the LLM for extraction and
any LLM tiers you select. Choose `seeds="embeddings"` or `level="max"` to
use embedding seeds. The provider's scorer is available but not switched on:
retrieval calls `rerank` only where reranking would otherwise run `embeddings`,
such as `level="max"`, and reports the tier as `custom`. Other levels keep
reranking off. An explicit `rerank` tier takes precedence. Passing
`llm`, `embedder`, or `reranker` overrides the corresponding capability.

## Configure the chat endpoint

If the gateway implements the chat API of an existing route, set
`GATEWAY_CHAT_ROUTE` to a provider identifier supported by the SDK whose API
the gateway implements, and `GATEWAY_TOKEN` to the gateway credential. Use the
gateway's chat API base URL and the model alias the gateway exposes. The route
must support structured replies.

Install the `llm` extra for Python.

```python
import os

from selfgraph import LLMConfig, SelfGraph, SQLiteStore

store = SQLiteStore("graph.sqlite")
chat = LLMConfig(
    provider=os.environ["GATEWAY_CHAT_ROUTE"],
    base_url="https://gateway.example.test/v1",
    model="chat-default",
    api_key=os.environ["GATEWAY_TOKEN"],
)
graph = SelfGraph(store, llm=chat)
```

In TypeScript, install `ai` and the AI SDK package for the route's provider, for
example `npm install ai @ai-sdk/openai` when the route is `openai`.
[TypeScript](typescript.md#install) lists the package for each provider.

```typescript
import { type LLMConfig, SelfGraph, SQLiteStore } from "@hydradb/selfgraph";

const store = new SQLiteStore("graph.sqlite");
const chat: LLMConfig = {
  provider: process.env.GATEWAY_CHAT_ROUTE!,
  base_url: "https://gateway.example.test/v1",
  model: "chat-default",
  api_key: process.env.GATEWAY_TOKEN!,
};
const graph = new SelfGraph(store, { llm: chat });
```

## Ollama and other OpenAI-compatible servers

For Ollama, set `provider` to `ollama` and `base_url` to the server root, such as
`http://localhost:11434`; `http://localhost:11434/v1` works too. Python calls
Ollama's own API through litellm, and TypeScript calls its OpenAI-compatible API
under `/v1` with `@ai-sdk/openai-compatible`.

```python
LLMConfig(provider="ollama", model="llama3.1", base_url="http://localhost:11434")
```

For any other server with an OpenAI-compatible chat API, such as vLLM or LM
Studio, give a provider name neither SDK knows, such as `local`, and the
`base_url` that ends where `/chat/completions` starts. Both SDKs then call
`<base_url>/chat/completions` and send the output schema as a `json_schema`
response format, as they do for `provider="openai"` with a `base_url`.

```python
LLMConfig(provider="local", model="qwen3-8b", base_url="http://localhost:8000/v1", api_key="token")
```

For Anthropic, `base_url` is the server root or the same with `/v1`; both SDKs
call `<root>/v1/messages`.

Pass `extra_headers` for headers a gateway needs on every call, such as a tenant
id, and `extra_body` for fields to add to each request body. They are sent with
LLM calls only, not with embedding calls. Header values are secrets, as `api_key`
is: a printed or dumped `LLMConfig` shows them as `**********`.

```python
LLMConfig(
    provider="openai",
    model="gpt-4o-mini",
    base_url="https://gateway.example.test/v1",
    extra_headers={"x-tenant": "acme"},
    extra_body={"route": "eu"},
)
```

An `LLMConfig` also takes `timeout`, `concurrency`, and `max_tokens`, the most
output tokens each call may use. Unset, `max_tokens` is 8192 in both SDKs, so the
gateway sees the same limit from either; see [LLM options](inserting.md#with-an-llm).
A model or server that allows fewer output tokens than 8192 rejects every call
at the default, so set `max_tokens` (or `--llm-max-tokens`) at or below its limit.

## Use a custom gateway for all three capabilities

This example reuses configured chat generation and adds custom gateway
endpoints for retrieval. It assumes the same gateway implements these routes.

- `POST /v1/embed` with `{"texts": ["..."]}` and returns `{"vectors": [[0.1, 0.2]]}`.
- `POST /v1/rerank` with `{"query": "...", "texts": ["..."]}` and returns `{"scores": [0.9]}`.

The adapter turns the existing scorer's `score` method into `Provider.rerank`.
The example enables the `rerank` task so retrieval calls it.
Use your gateway's request and response shapes in the adapter methods.

Reuse `chat` from the Python example.

```python
import asyncio
import json
from urllib.request import Request, urlopen

from pydantic import TypeAdapter

from selfgraph import EmbeddingVectors, RerankScores, SelfGraph, build_provider

def post(path, payload):
    request = Request(
        f"{chat.base_url}/{path}",
        data=json.dumps(payload).encode(),
        headers={
            "Authorization": f"Bearer {chat.api_key.get_secret_value()}",
            "Content-Type": "application/json",
        },
    )
    with urlopen(request, timeout=30) as response:
        return json.load(response)

class GatewayRetrieval:
    async def embed(self, texts: list[str]) -> EmbeddingVectors:
        reply = await asyncio.to_thread(post, "embed", {"texts": texts})
        return TypeAdapter(EmbeddingVectors).validate_python(reply["vectors"])

    async def score(self, query: str, texts: list[str]) -> RerankScores:
        reply = await asyncio.to_thread(post, "rerank", {"query": query, "texts": texts})
        return TypeAdapter(RerankScores).validate_python(reply["scores"])

retrieval = GatewayRetrieval()
provider = build_provider(chat, retrieval, retrieval)
graph = SelfGraph(store, provider=provider, seeds="embeddings", llm_tasks={"rerank": {"enabled": True}})
```

Reuse `chat` from the TypeScript example.

```typescript
import {
  buildProvider,
  type EmbeddingVectors,
  type RerankScores,
  SelfGraph,
} from "@hydradb/selfgraph";
import { z } from "zod";

async function post(path: string, payload: object): Promise<unknown> {
  const response = await fetch(`${chat.base_url}/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${chat.api_key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Gateway request failed (${response.status})`);
  return response.json();
}

const retrieval = {
  async embed(texts: string[]): Promise<EmbeddingVectors> {
    const reply = await post("embed", { texts });
    return z.object({ vectors: z.array(z.array(z.number())) }).parse(reply).vectors;
  },
  async score(query: string, texts: string[]): Promise<RerankScores> {
    const reply = await post("rerank", { query, texts });
    return z.object({ scores: z.array(z.number()) }).parse(reply).scores;
  },
};
const provider = buildProvider(chat, retrieval, retrieval);
const graph = new SelfGraph(store, {
  provider,
  seeds: "embeddings",
  llm_tasks: { rerank: { enabled: true } },
});
```

For a gateway with its own generation API, implement `generate`, `embed`,
and `rerank` on your provider and pass it directly as `provider`.
