# Tracing

SelfGraph emits OpenTelemetry spans for inserts, retrieval, search, traversal, code
indexing, entity and fact changes, maintenance, opening a store, CLI commands, and
LLM calls when the OpenTelemetry API is installed:

```bash
pip install "selfgraph[otel]"     # Python: opentelemetry-api
npm install @opentelemetry/api    # TypeScript: an optional peer
```

The setup below also needs the SDK and, in Node, a context manager:

```bash
pip install opentelemetry-sdk
npm install @opentelemetry/sdk-trace-base @opentelemetry/context-async-hooks
```

Without the API package nothing is traced and nothing fails. In TypeScript the
same holds when the app's copy of `@opentelemetry/api` is older than the one
SelfGraph loads: the API refuses the older global provider, so the spans are
dropped without an error. Keep one version of the package in the app. SelfGraph only
calls the API with the tracer `selfgraph`. You set up the SDK and an exporter;
until you do, the spans cost next to nothing and go nowhere.

Both examples print spans on stderr. Keep them off stdout: the CLI prints its JSON
there and `selfgraph mcp` speaks its protocol there, so a span on stdout breaks
both. `ConsoleSpanExporter` writes to stdout unless told otherwise. For real use,
send spans to a collector, for example with an OTLP exporter.

```python
import sys

from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor, ConsoleSpanExporter

provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(ConsoleSpanExporter(out=sys.stderr)))
trace.set_tracer_provider(provider)
```

```ts
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
} from "@opentelemetry/sdk-trace-base";

const stderrExporter: SpanExporter = {
  export(spans: ReadableSpan[], done) {
    for (const span of spans) process.stderr.write(`${JSON.stringify({ name: span.name, attributes: span.attributes })}\n`);
    done({ code: 0 });
  },
  async shutdown() {},
};

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new BatchSpanProcessor(stderrExporter)] }));
```

The CLI and the MCP server run the same code, so they emit the same spans once a
provider is set, for example by `opentelemetry-instrument selfgraph mcp` in Python
(`opentelemetry-instrument` comes with `pip install opentelemetry-distro`, which the
`otel` extra does not install), or in Node by putting the setup above in `tracing.mjs` and running
`NODE_OPTIONS=--import=./tracing.mjs selfgraph mcp`. Both flush the spans a batch
processor still holds before they exit; the Node CLI waits at most two seconds for
the exporter.

## Spans

| Span | Wraps | Attributes |
|------|-------|------------|
| `selfgraph.insert.text` | `insert.text` | `selfgraph.entities`, `selfgraph.relations`, `selfgraph.preferences`, `selfgraph.decisions`, `selfgraph.merges`, `selfgraph.warnings`, `selfgraph.warning_codes`, and `selfgraph.tier.<name>` for each tier in the result |
| `selfgraph.insert.facts` | `insert.facts` | the same as `insert.text` |
| `selfgraph.insert.sync` | `insert.sync` | `selfgraph.sources`, `selfgraph.sources.added`, `.updated`, `.unchanged`, `.moved`, `.removed`, `selfgraph.warnings`, and `selfgraph.warning_codes` |
| `selfgraph.retrieve` | `retrieve` | `selfgraph.seeds`, `selfgraph.entities`, `selfgraph.relations`, `selfgraph.hubs`, `selfgraph.truncated`, `selfgraph.reason`, `selfgraph.tier.seeds`, `selfgraph.tier.traversal`, `selfgraph.tier.rerank` |
| `selfgraph.search` | `search` | `selfgraph.hits`, `selfgraph.entities`, `selfgraph.passages`, `selfgraph.reason`, `selfgraph.tier.seeds`, `selfgraph.tier.rerank` |
| `selfgraph.neighbors` | `neighbors` | `selfgraph.entities`, `selfgraph.relations`, `selfgraph.truncated` |
| `selfgraph.find_path` | `find_path` (`findPath`) | `selfgraph.found`, `selfgraph.steps` |
| `selfgraph.code.index` | `code.index` | `selfgraph.files`, `selfgraph.files.added`, `.updated`, `.unchanged`, `.removed`, `selfgraph.skipped`, `selfgraph.warnings`, `selfgraph.warning_codes` |
| `selfgraph.<resource>.<method>` | `create`, `list`, `update`, and `delete` of `entities`, `relations`, `preferences`, and `decisions`, and each `maintenance` call, such as `selfgraph.entities.create` or `selfgraph.maintenance.dedupe_relations` | none but the namespace |
| `selfgraph.open` | initializing the store and loading the namespace's schema, on `initialize` or the first call | none but the namespace |
| `selfgraph.write.lock` | waiting to begin a write transaction, which holds the store's write lock | none |
| `selfgraph.write.retry` | the wait before a write is retried after a `TransientError` | `selfgraph.attempt` (1 for the first retry) and `selfgraph.retry.code`, the error's code |
| `selfgraph.spacy.load` | loading the spaCy model, once per process (Python only) | none |
| `selfgraph.cli` | one CLI command, except `mcp` and `studio`, which run until stopped | `selfgraph.command`, such as `selfgraph entities create`, and `selfgraph.exit_code` |
| `selfgraph.llm` | one LLM call | `selfgraph.llm.task`: `extraction`, `resolution`, or `contradiction`; `gen_ai.provider.name` and `gen_ai.request.model` when the client has a `model_id` such as `openai/gpt-4o-mini`; `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens` when the provider reports them |

Every span from `selfgraph.insert.text` to `selfgraph.open` in the table also
carries `selfgraph.namespace`. The counts are those of the returned result.
`selfgraph.warning_codes` lists the distinct warning codes in sorted order and is
left out when there are none. `selfgraph.reason` is the result's `reason`, such
as `no_seeds_matched`, and is left out when the result has none. `insert.sync`
runs `insert.text` for each changed source, so those spans sit under the sync
span, and each LLM call, lock wait, and retry sits under the call that made it.
In Node, that nesting needs a context manager such as the one above; the Node SDK
registers one for you.

Span names and attribute keys are the same in both SDKs.

## Errors

A call that fails sets the span status to error with the [error code](errors.md)
as its description, and sets `selfgraph.error.code` and `error.type` to that code.
An error without a SelfGraph code is `internal_error`, and so is a call that is
cancelled or times out, such as under `asyncio.wait_for`. The error is raised
unchanged.

## What is never recorded

Spans carry only the namespace, counts, flags, tier names, warning codes, the
empty reason, the LLM task, provider and model, the CLI command path and exit
code, and the error code. Text, queries, prompts, replies, ids, names, property
values, error messages, and credentials are never span attributes or events.

Logs are not spans. See [warnings and logging](errors.md#warnings-and-logging).

Anonymous usage reporting is separate and on by default. See [usage telemetry](telemetry.md)
for turning it off (`SELFGRAPH_TELEMETRY=false` or `DO_NOT_TRACK=1`) and the exact payload.
