# Integrations

SelfGraph needs no adapter package. This page shows the glue for agent
frameworks, web services, and notebooks. For tests, see [Testing](testing.md).

## Agent frameworks

There are two ways to give an agent SelfGraph tools: run the
[MCP server](mcp.md) and let the framework load its tools, or wrap graph
methods in your own process.

### Over MCP

Install `selfgraph[mcp]`. Each framework starts `selfgraph mcp` over stdio and
gets the [core tools](mcp.md#tool-profiles). The server reads its store from
`SELFGRAPH_*` variables, as in [From settings](backends.md#from-settings). These
clients pass a server only a few environment variables, so each example hands
it all of yours, keys included. Do that only for a server you trust as much as
your own code. For any other, pass just `PATH`, `HOME`, and the variables it
needs.

LangChain, with `langchain-mcp-adapters`, which needs an older `mcp` than
`selfgraph[mcp]` does, so install SelfGraph apart from it, for example with
`uv tool install "selfgraph[mcp]"`:

```python
import os

from langchain_mcp_adapters.client import MultiServerMCPClient

server = {"command": "selfgraph", "args": ["mcp"], "env": dict(os.environ), "transport": "stdio"}
client = MultiServerMCPClient({"selfgraph": server})
tools = await client.get_tools()
```

LlamaIndex, with `llama-index-tools-mcp`:

```python
import os

from llama_index.tools.mcp import BasicMCPClient, McpToolSpec

client = BasicMCPClient("selfgraph", args=["mcp"], env=dict(os.environ))
tools = await McpToolSpec(client=client).to_tool_list_async()
```

The OpenAI Agents SDK:

```python
import os

from agents import Agent
from agents.mcp import MCPServerStdio

params = {"command": "selfgraph", "args": ["mcp"], "env": dict(os.environ)}
async with MCPServerStdio(params=params) as server:
    agent = Agent(name="assistant", mcp_servers=[server])
```

### Wrap methods

A Python graph method can be a tool as it is. Its signature lists only its real
arguments, so a framework builds the tool's schema from them. A misspelled
argument in a direct call raises `ValidationError` with the closest name, but
LangChain drops it silently before the method runs. Results are pydantic models;
most frameworks turn them into text with `str()`. To control what the agent
reads, wrap the call in a function that returns text:

```python
async def recall(query: str) -> str:
    """Recall what the graph holds about a question."""
    return (await graph.retrieve(query)).context
```

LangChain:

```python
from langchain_core.tools import StructuredTool, tool

find_entities = StructuredTool.from_function(
    coroutine=graph.entities.find, name="find_entities", description="Look up entities by name."
)
recall_tool = tool(recall)
```

LlamaIndex:

```python
from llama_index.core.tools import FunctionTool

find_entities = FunctionTool.from_defaults(async_fn=graph.entities.find, name="find_entities")
recall_tool = FunctionTool.from_defaults(async_fn=recall)
```

The OpenAI Agents SDK. Its strict mode rejects a mapping argument such as
`external_id`, so turn it off for methods that take one:

```python
from agents import function_tool

find_entities = function_tool(graph.entities.find, strict_mode=False)
recall_tool = function_tool(recall)
```

In TypeScript, wrap the call the same way, for example with LangChain.js:

```js
import { tool } from "@langchain/core/tools";
import { z } from "zod";

const recall = tool(async ({ query }) => (await graph.retrieve(query)).context, {
  name: "recall",
  description: "Recall what the graph holds about a question.",
  schema: z.object({ query: z.string() }),
});
```

### Extract with a framework's chat model

Extraction takes any object with the `LLMClient` method
`generate(system=, user=, output=)`, which returns an instance of `output`, a
pydantic model ([your own client](inserting.md#your-own-client-or-extractor)). A LangChain chat model fits through
`with_structured_output`:

```python
from langchain_openai import ChatOpenAI

from selfgraph import SelfGraph, SQLiteStore


class LangChainLLM:
    def __init__(self, model):
        self.model = model

    async def generate(self, *, system, user, output):
        return await self.model.with_structured_output(output).ainvoke([("system", system), ("human", user)])


graph = SelfGraph(SQLiteStore("graph.db"), llm=LangChainLLM(ChatOpenAI(model="gpt-4.1-mini")))
```

A LlamaIndex LLM fits through `as_structured_llm`:

```python
from llama_index.core.llms import ChatMessage
from llama_index.llms.openai import OpenAI


class LlamaIndexLLM:
    def __init__(self, llm):
        self.llm = llm

    async def generate(self, *, system, user, output):
        messages = [ChatMessage(role="system", content=system), ChatMessage(role="user", content=user)]
        return (await self.llm.as_structured_llm(output).achat(messages)).raw


graph = SelfGraph(SQLiteStore("graph.db"), llm=LlamaIndexLLM(OpenAI(model="gpt-4.1-mini")))
```

Extraction calls `generate` once per pass for each chunk, so the model's own
retries and rate limits apply to each call.

## Web services

Open one graph when the service starts, share it between requests, and close it
when the service stops. A graph is safe to use from concurrent requests on one
event loop. With FastAPI, do this in `lifespan`:

```python
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request

from selfgraph import SelfGraph, SQLiteStore


@asynccontextmanager
async def lifespan(app: FastAPI):
    async with SelfGraph(SQLiteStore("graph.db")) as graph:
        app.state.graph = graph
        yield


app = FastAPI(lifespan=lifespan)


@app.get("/recall")
async def recall_route(request: Request, q: str):
    return (await request.app.state.graph.retrieve(q)).model_dump(mode="json")
```

To keep tenants apart, give each namespace its own `SelfGraph` on the same
store. The store stays open until the last graph on it closes
([backends](backends.md)). Create each graph once and keep it,
since a graph holds the store until it is closed. The `default` graph below opens
with the service, so the store closes even when no tenant asked for one:

```python
from contextlib import asynccontextmanager

from fastapi import FastAPI

from selfgraph import SelfGraph, SQLiteStore


@asynccontextmanager
async def tenant_lifespan(app: FastAPI):
    store = SQLiteStore("graph.db")
    app.state.graphs = {"default": SelfGraph(store)}
    try:
        yield
    finally:
        for graph in app.state.graphs.values():
            await graph.close()


def graph_for(app: FastAPI, namespace: str) -> SelfGraph:
    graphs = app.state.graphs
    if namespace not in graphs:
        graphs[namespace] = SelfGraph(graphs["default"].store, namespace=namespace)
    return graphs[namespace]
```

A graph sets up its store on first use, so the first request in a namespace
takes a little longer. Embedded stores keep a file to one writing process: run
one worker, or use a server store when you run several
([concurrency](backends.md#concurrency)).

## Notebooks

Jupyter and IPython run an event loop, so `await` works at the top level of a
cell:

```python
from selfgraph import SelfGraph, SQLiteStore

graph = SelfGraph(SQLiteStore("notebook.db"))
await graph.insert.facts({"entities": [{"type": "Person", "name": "Ann"}]})
await graph.entities.find("Ann")
```

`SyncSelfGraph` also works in a notebook. It runs the graph on its own thread,
so it does not need the kernel's loop:

```python
from selfgraph import SQLiteStore, SyncSelfGraph

with SyncSelfGraph(SQLiteStore(":memory:")) as sync_graph:
    print(sync_graph.entities.create("Acme", "Company").id)
```

Close a graph you opened without `with` before you stop or restart the kernel,
so it does not keep the store's file open: `await graph.close()`, or
`sync_graph.close()`.

SelfGraph does not depend on pandas or networkx. Results are pydantic models,
so `model_dump()` turns them into rows and edges:

```python
import networkx as nx
import pandas as pd

entities = [e async for e in graph.entities.iterate()]
relations = [r async for r in graph.relations.iterate()]
people = pd.DataFrame([e.model_dump() for e in entities])
facts = pd.DataFrame([r.model_dump() for r in relations])

g = nx.MultiDiGraph()
g.add_nodes_from((e.id, {"name": e.name, "type": e.type}) for e in entities)
g.add_edges_from((r.from_entity, r.to_entity, {"type": r.type}) for r in relations)
```
