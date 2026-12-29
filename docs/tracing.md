# Tracing

SelfGraph emits OpenTelemetry spans for inserts, retrieval, search, traversal, code
indexing, and LLM calls when the OpenTelemetry API is installed:

```bash
pip install "selfgraph[otel]"     # Python: opentelemetry-api
npm install @opentelemetry/api    # TypeScript: an optional peer
```

Without the API package nothing is traced and nothing fails. SelfGraph only
calls the API with the tracer `selfgraph`. You set up the SDK and an exporter;
until you do, the spans cost next to nothing and go nowhere.

```python
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor, ConsoleSpanExporter

provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(ConsoleSpanExporter()))
trace.set_tracer_provider(provider)
```

```ts
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, BatchSpanProcessor, ConsoleSpanExporter } from "@opentelemetry/sdk-trace-base";

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
trace.setGlobalTracerProvider(
  new BasicTracerProvider({ spanProcessors: [new BatchSpanProcessor(new ConsoleSpanExporter())] }),
);
```

The CLI and the MCP server run the same code, so they emit the same spans once a
provider is set, for example by `opentelemetry-instrument selfgraph mcp` in Python,
or in Node by putting the setup above in `tracing.mjs` and running
`NODE_OPTIONS=--import=./tracing.mjs selfgraph mcp`. Both flush the spans a batch
processor still holds before they exit; the Node CLI waits at most two seconds for
the exporter.

## Spans

| Span | Wraps | Attributes |
|------|-------|------------|
| `selfgraph.insert.text` | `insert.text` | `selfgraph.entities`, `selfgraph.relations`, `selfgraph.preferences`, `selfgraph.decisions`, `selfgraph.merges`, `selfgraph.warnings`, and `selfgraph.tier.<name>` for each tier in the result |
| `selfgraph.insert.facts` | `insert.facts` | the same as `insert.text` |
| `selfgraph.insert.sync` | `insert.sync` | `selfgraph.sources`, `selfgraph.sources.added`, `.updated`, `.unchanged`, `.removed`, and `selfgraph.warnings` |
| `selfgraph.retrieve` | `retrieve` | `selfgraph.seeds`, `selfgraph.entities`, `selfgraph.relations`, `selfgraph.hubs`, `selfgraph.tier.seeds`, `selfgraph.tier.traversal` |
| `selfgraph.search` | `search` | `selfgraph.hits`, `selfgraph.entities`, `selfgraph.passages`, `selfgraph.tier.seeds`, `selfgraph.tier.rerank` |
| `selfgraph.neighbors` | `neighbors` | `selfgraph.entities`, `selfgraph.relations`, `selfgraph.truncated` |
| `selfgraph.find_path` | `find_path` (`findPath`) | `selfgraph.found`, `selfgraph.steps` |
| `selfgraph.code.index` | `code.index` | `selfgraph.files`, `selfgraph.files.added`, `.updated`, `.unchanged`, `.removed`, `selfgraph.skipped`, `selfgraph.warnings` |
| `selfgraph.llm` | one LLM call | `selfgraph.llm.task`: `extraction`, `resolution`, or `contradiction`; `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens` when the provider reports them |

Every span but `selfgraph.llm` also carries `selfgraph.namespace`. The counts are
those of the returned result. `insert.sync` runs `insert.text` for each changed
source, so those spans sit under the sync span, and each LLM call sits under the
insert that made it. In Node, that nesting needs a context manager such as the
one above; the Node SDK registers one for you.

Span names and attribute keys are the same in both SDKs.

## Errors

A call that fails sets the span status to error with the [error code](errors.md)
as its description, and sets `selfgraph.error.code` and `error.type` to that code.
An error without a SelfGraph code is `internal_error`, and so is a call that is
cancelled or times out, such as under `asyncio.wait_for`. The error is raised
unchanged.

## What is never recorded

Spans carry only the namespace, counts, flags, tier names, the LLM task, and the
error code. Text, queries, prompts, replies, ids, names, property values, error
messages, and credentials are never span attributes or events.

Anonymous usage reporting is separate and on by default. See [usage telemetry](telemetry.md)
for turning it off (`SELFGRAPH_TELEMETRY=false` or `DO_NOT_TRACK=1`) and the exact payload.
