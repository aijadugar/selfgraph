import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { MockLanguageModelV4 } from "ai/test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { z } from "zod";

import { available } from "../src/code/parse.js";
import { type LLMClient, type LogFields, NotFoundError, setLogger, TransientError } from "../src/index.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir } from "./helpers.js";

const FACTS = {
  entities: [
    { type: "Person", name: "Ann" },
    { type: "Company", name: "Acme" },
  ],
  relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" }],
};

const EMPTY_LLM: LLMClient = {
  async generate({ output }) {
    const kind = Object.keys((output as z.ZodObject<z.ZodRawShape>).shape)[0]!;
    return { [kind]: [] } as never;
  },
};

const exporter = new InMemorySpanExporter();

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
});

afterAll(() => {
  trace.disable();
  context.disable();
});

beforeEach(() => exporter.reset());

const HIDE_API = `export async function resolve(specifier, context, next) {
  if (specifier === "@opentelemetry/api") {
    throw Object.assign(new Error("Cannot find package '@opentelemetry/api'"), { code: "ERR_MODULE_NOT_FOUND" });
  }
  return next(specifier, context);
}
`;

const PROVIDER = `import { trace } from "API";
import { BasicTracerProvider, SimpleSpanProcessor } from "SDK";
const exporter = {
  export(spans, done) {
    for (const span of spans) {
      const root = span.name === "selfgraph.cli" ? \` \${JSON.stringify(span.attributes)}\` : "";
      process.stderr.write(\`span \${span.name}\${root}\\n\`);
    }
    done({ code: 0 });
  },
  shutdown: async () => {},
};
trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
`;

const STEPS = new Set(["selfgraph.open", "selfgraph.write.lock", "selfgraph.write.retry"]);
const calls = () => exporter.getFinishedSpans().filter((s) => !STEPS.has(s.name));
const finished = () => calls().map((s) => [s.name, { ...s.attributes }] as const);

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "trace");

  it("emits a search span with hit counts and tiers", async () => {
    const g = open();
    await g.insert.facts(FACTS);
    await g.search("Ann", { kinds: ["entity"] });
    expect(finished().at(-1)).toEqual([
      "selfgraph.search",
      {
        "selfgraph.namespace": g.namespace,
        "selfgraph.hits": 1,
        "selfgraph.entities": 1,
        "selfgraph.passages": 0,
        "selfgraph.tier.seeds": "bm25",
        "selfgraph.tier.rerank": "off",
      },
    ]);
  });

  it("emits spans for inserts and reads with counts and tiers", async () => {
    const g = open();
    const ns = g.namespace;
    await g.insert.facts(FACTS);
    await g.retrieve("Ann");
    await g.neighbors("person:ann");
    await g.findPath("person:ann", "company:acme");
    expect(finished()).toEqual([
      [
        "selfgraph.insert.facts",
        {
          "selfgraph.namespace": ns,
          "selfgraph.entities": 2,
          "selfgraph.relations": 1,
          "selfgraph.preferences": 0,
          "selfgraph.decisions": 0,
          "selfgraph.merges": 0,
          "selfgraph.warnings": 0,
          "selfgraph.tier.resolution": "default",
          "selfgraph.tier.contradiction": "warn",
        },
      ],
      [
        "selfgraph.retrieve",
        {
          "selfgraph.namespace": ns,
          "selfgraph.seeds": 1,
          "selfgraph.entities": 2,
          "selfgraph.relations": 1,
          "selfgraph.hubs": 0,
          "selfgraph.truncated": false,
          "selfgraph.tier.seeds": "bm25",
          "selfgraph.tier.traversal": "bfs",
          "selfgraph.tier.rerank": "off",
        },
      ],
      [
        "selfgraph.neighbors",
        {
          "selfgraph.namespace": ns,
          "selfgraph.entities": 1,
          "selfgraph.relations": 1,
          "selfgraph.truncated": false,
        },
      ],
      ["selfgraph.find_path", { "selfgraph.namespace": ns, "selfgraph.found": true, "selfgraph.steps": 1 }],
    ]);
    expect(new Set(exporter.getFinishedSpans().map((s) => s.instrumentationScope.name))).toEqual(
      new Set(["selfgraph"]),
    );
  });

  it("puts LLM token usage on each LLM span and sums it on the insert result", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        const schema = JSON.stringify((options as { responseFormat?: { schema?: unknown } }).responseFormat?.schema);
        const kind = ["entities", "relations", "preferences", "decisions"].find((k) => schema.includes(`"${k}"`))!;
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ [kind]: [] }) }],
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: {
            inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 3, text: 3, reasoning: 0 },
          },
          warnings: [],
        } as never;
      },
    });
    const result = await open({ llm: model }).insert.text("Ann works at Acme.");
    expect(result.usage).toEqual({ input_tokens: 28, output_tokens: 12 });
    const llm = exporter.getFinishedSpans().filter((s) => s.name === "selfgraph.llm");
    expect(
      llm.map((s) => [s.attributes["gen_ai.usage.input_tokens"], s.attributes["gen_ai.usage.output_tokens"]]),
    ).toEqual([
      [7, 3],
      [7, 3],
      [7, 3],
      [7, 3],
    ]);
    expect((await open({ llm: EMPTY_LLM }).insert.text("Ann works at Acme.")).usage).toBeNull();
  });

  it("counts the tokens of replies asked again or refused, and reported zeros", async () => {
    const KNOWS = [{ from_name: "Ann", type: "KNOWS", to_name: "Bob", properties: {}, event_time: null }];
    let bad = 1;
    let tokens = 1;
    let calls = 0;
    let entityCalls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        const schema = JSON.stringify((options as { responseFormat?: { schema?: unknown } }).responseFormat?.schema);
        const kind = ["entities", "relations", "preferences", "decisions"].find((k) => schema.includes(`"${k}"`))!;
        calls += 1;
        const broken = kind === "entities" && ++entityCalls <= bad;
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(broken ? { nope: 1 } : { [kind]: kind === "relations" ? KNOWS : [] }),
            },
          ],
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: {
            inputTokens: { total: tokens, noCache: tokens, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: tokens, text: tokens, reasoning: 0 },
          },
          warnings: [],
        } as never;
      },
    });
    const insert = async () => {
      [calls, entityCalls] = [0, 0];
      exporter.reset();
      const result = await open({ llm: model }).insert.text("Ann works at Acme.");
      const spans = exporter.getFinishedSpans().filter((s) => s.name === "selfgraph.llm");
      const total = spans.reduce((sum, s) => sum + Number(s.attributes["gen_ai.usage.input_tokens"]), 0);
      expect(total).toBe(result.usage!.input_tokens);
      return result.usage;
    };
    expect([await insert(), calls]).toEqual([{ input_tokens: 5, output_tokens: 5 }, 5]);
    bad = 99;
    expect(await insert()).toEqual({ input_tokens: calls, output_tokens: calls });
    bad = tokens = 0;
    expect([await insert(), calls]).toEqual([{ input_tokens: 0, output_tokens: 0 }, 4]);
  });

  it("nests text and LLM spans under sync without text in attributes", async () => {
    const g = open({ llm: EMPTY_LLM });
    await g.insert.sync({ doc: "Ann works at Acme in Paris." });
    const spans = exporter.getFinishedSpans();
    const byName = new Map(spans.map((s) => [s.name, s]));
    const text = byName.get("selfgraph.insert.text")!;
    const sync = byName.get("selfgraph.insert.sync")!;
    expect(text.parentSpanContext?.spanId).toBe(sync.spanContext().spanId);
    const llm = spans.filter((s) => s.name === "selfgraph.llm");
    expect(llm.length).toBeGreaterThan(0);
    expect(new Set(llm.map((s) => s.attributes["selfgraph.llm.task"]))).toEqual(new Set(["extraction"]));
    expect(llm.every((s) => s.parentSpanContext?.spanId === text.spanContext().spanId)).toBe(true);
    expect({ ...sync.attributes }).toEqual({
      "selfgraph.namespace": g.namespace,
      "selfgraph.sources": 1,
      "selfgraph.sources.added": 1,
      "selfgraph.sources.updated": 0,
      "selfgraph.sources.unchanged": 0,
      "selfgraph.sources.removed": 0,
      "selfgraph.sources.moved": 0,
      "selfgraph.warnings": 0,
    });
    await g.insert.sync({ new: "Ann works at Acme in Paris." }, { remove_missing: true });
    const moved = exporter.getFinishedSpans().filter((s) => s.name === "selfgraph.insert.sync");
    expect(
      moved.map((s) => [s.attributes["selfgraph.sources.moved"], s.attributes["selfgraph.sources.added"]]),
    ).toEqual([
      [0, 1],
      [1, 0],
    ]);
    expect(text.attributes["selfgraph.tier.extraction"]).toBe("llm");
    const values = spans.flatMap((s) => Object.values(s.attributes));
    expect(values.some((v) => typeof v === "string" && (v.includes("Ann") || v.includes("Paris")))).toBe(false);
  });

  it("sets the status and code on an error", async () => {
    const g = open();
    await expect(g.neighbors("person:nobody")).rejects.toThrow(NotFoundError);
    const [opened, span] = exporter.getFinishedSpans();
    expect([opened!.name, opened!.status.code]).toEqual(["selfgraph.open", SpanStatusCode.UNSET]);
    expect(span!.status).toEqual({ code: SpanStatusCode.ERROR, message: "not_found" });
    expect(span!.attributes["selfgraph.error.code"]).toBe("not_found");
    expect(span!.attributes["error.type"]).toBe("not_found");
    expect(span!.events).toEqual([]);
  });

  it("names the empty reason and the warning codes", async () => {
    const g = open({ extraction: "regex" });
    await g.insert.text("Ann works at Acme.");
    await g.retrieve("salary review");
    await g.search("salary review");
    const byName = new Map(finished());
    expect(byName.get("selfgraph.insert.text")!["selfgraph.warning_codes"]).toEqual(["basic_extraction"]);
    expect(byName.get("selfgraph.retrieve")!["selfgraph.reason"]).toBe("no_seeds_matched");
    expect(byName.get("selfgraph.retrieve")!["selfgraph.truncated"]).toBe(false);
    expect(byName.get("selfgraph.search")!["selfgraph.reason"]).toBe("no_matches");
  });

  it("names the provider and model on LLM spans", async () => {
    await open({ llm: { ...EMPTY_LLM, model_id: "openai/gpt-4o-mini" } as LLMClient }).insert.text(
      "Ann works at Acme.",
    );
    const llm = exporter.getFinishedSpans().filter((s) => s.name === "selfgraph.llm");
    expect(llm.length).toBeGreaterThan(0);
    expect(new Set(llm.map((s) => s.attributes["gen_ai.provider.name"]))).toEqual(new Set(["openai"]));
    expect(new Set(llm.map((s) => s.attributes["gen_ai.request.model"]))).toEqual(new Set(["gpt-4o-mini"]));
  });

  it("has spans for entity changes, maintenance, opening, and the write lock", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.list();
    await g.maintenance.prune({ orphaned: true, dry_run: true });
    const spans = exporter.getFinishedSpans();
    expect(spans.map((s) => s.name).filter((n) => /^selfgraph\.(entities|maintenance)\./.test(n))).toEqual([
      "selfgraph.entities.create",
      "selfgraph.entities.list",
      "selfgraph.maintenance.prune",
    ]);
    const byName = new Map(spans.map((s) => [s.name, s]));
    expect({ ...byName.get("selfgraph.entities.create")!.attributes }).toEqual({ "selfgraph.namespace": g.namespace });
    expect(byName.get("selfgraph.open")!.attributes["selfgraph.namespace"]).toBe(g.namespace);
    expect(byName.get("selfgraph.write.lock")!.parentSpanContext?.spanId).toBe(
      byName.get("selfgraph.entities.create")!.spanContext().spanId,
    );
  });

  it("has a span for each retry of a write", async () => {
    const g = open();
    if (g.store.waitsForWriters) return;
    await g.initialize();
    const store = g.store as unknown as { transaction: (fn: unknown) => Promise<unknown> };
    const begin = store.transaction;
    let failed = false;
    store.transaction = function (this: unknown, fn: unknown) {
      if (failed) return begin.call(this, fn);
      failed = true;
      return Promise.reject(new TransientError("busy"));
    };
    try {
      await g.entities.create("Ann", "Person");
    } finally {
      store.transaction = begin;
    }
    const spans = exporter.getFinishedSpans();
    expect(spans.filter((s) => s.name === "selfgraph.write.retry").map((s) => ({ ...s.attributes }))).toEqual([
      { "selfgraph.attempt": 1, "selfgraph.retry.code": "write_conflict" },
    ]);
    expect(spans.find((s) => s.name === "selfgraph.write.lock")!.status.code).toBe(SpanStatusCode.ERROR);
  });

  it("gives log messages the warning code and the namespace", async () => {
    const g = open({ extraction: "regex" });
    const seen: LogFields[] = [];
    const previous = setLogger((_message, _level, fields) => seen.push(fields));
    try {
      await g.insert.text("Ann works at Acme.");
    } finally {
      setLogger(previous);
    }
    expect(seen).toContainEqual({ code: "basic_extraction", namespace: g.namespace });
    expect(seen).toContainEqual({ code: null, namespace: g.namespace });
  });

  it.runIf(available("python"))("emits a span for code.index", async () => {
    const dir = tempDir("trace-code");
    writeFileSync(join(dir, "app.py"), "def main():\n    return 1\n");
    const g = open();
    await g.code.index(dir);
    const span = exporter.getFinishedSpans().find((s) => s.name === "selfgraph.code.index")!;
    expect({ ...span.attributes }).toEqual({
      "selfgraph.namespace": g.namespace,
      "selfgraph.files": 1,
      "selfgraph.files.added": 1,
      "selfgraph.files.updated": 0,
      "selfgraph.files.unchanged": 0,
      "selfgraph.files.removed": 0,
      "selfgraph.skipped": 0,
      "selfgraph.warnings": 0,
    });
  });
}

const INSERT_SPANS = [
  "span selfgraph.open",
  "span selfgraph.write.lock",
  "span selfgraph.insert.facts",
  'span selfgraph.cli {"selfgraph.command":"selfgraph insert facts","selfgraph.exit_code":0}',
];

describe("built CLI", () => {
  beforeAll(buildCli);

  it("prints library messages at SELFGRAPH_LOG_LEVEL and refuses an unknown level", () => {
    const kuzu = ["--store", "kuzu", "--uri", join(tempDir("sg-log-"), "cli.kuzu"), "--namespace", "trace"];
    expect(runCli([...kuzu, "insert", "facts", "-"], { input: JSON.stringify(FACTS) }).code).toBe(0);
    const debug = runCli([...kuzu, "retrieve", "Ann"], { env: { SELFGRAPH_LOG_LEVEL: "DEBUG" } });
    expect(debug.err).toContain("selfgraph: retrieve: 1 seeds");
    expect(debug.err).not.toContain("Ann");
    const silent = runCli([...kuzu, "-q", "retrieve", "Ann"], { env: { SELFGRAPH_LOG_LEVEL: "debug" } });
    expect([silent.code, silent.err]).toEqual([0, ""]);
    const loud = runCli([...kuzu, "-vv", "retrieve", "Ann"], { env: { SELFGRAPH_LOG_LEVEL: "error" } });
    expect(loud.err).toContain("selfgraph: retrieve: 1 seeds");
    expect(loud.err).not.toContain("Ann");
    const text = { input: "Bob works at Beta." };
    expect(runCli([...kuzu, "insert", "text", "-"], text).err).toContain("selfgraph: basic_extraction:");
    const quiet = runCli([...kuzu, "insert", "text", "-"], { ...text, env: { SELFGRAPH_LOG_LEVEL: "error" } });
    expect([quiet.code, quiet.err]).toEqual([0, ""]);
    const bad = runCli([...kuzu, "retrieve", "Ann"], { env: { SELFGRAPH_LOG_LEVEL: "loud" } });
    expect([bad.code, bad.err.split("\n")[0]]).toEqual([
      2,
      "error[invalid_setting]: log_level must be one of debug, info, warning, error, got 'loud' (from SELFGRAPH_LOG_LEVEL)",
    ]);
  });

  it("sends spans to a provider set at startup, and none once the API cannot load", () => {
    const dir = tempDir("sg-trace-");
    const url = (name: string) => pathToFileURL(createRequire(import.meta.url).resolve(name)).href;
    const imports = (...names: string[]) => names.map((n) => `--import=${pathToFileURL(join(dir, n))}`).join(" ");
    writeFileSync(join(dir, "hooks.mjs"), HIDE_API);
    writeFileSync(
      join(dir, "hide.mjs"),
      'import { register } from "node:module";\nregister("./hooks.mjs", import.meta.url);\n',
    );
    const provider = PROVIDER.replace("API", url("@opentelemetry/api"));
    writeFileSync(join(dir, "provider.mjs"), provider.replace("SDK", url("@opentelemetry/sdk-trace-base")));
    const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "trace"];
    const env = { NODE_OPTIONS: imports("provider.mjs") };
    const inserted = runCli([...kuzu, "insert", "facts", "-"], { input: JSON.stringify(FACTS), env });
    expect([inserted.code, inserted.err.match(/^span .*$/gm)]).toEqual([0, INSERT_SPANS]);
    const near = runCli([...kuzu, "neighbors", "person:ann"], {
      env: { NODE_OPTIONS: imports("hide.mjs", "provider.mjs") },
    });
    expect([near.out, near.err.includes("span ")]).toMatchObject([
      { neighbors: [{ entity: { id: "company:acme" } }] },
      false,
    ]);
  });

  it("flushes the spans a batching provider holds before it exits", () => {
    const dir = tempDir("sg-trace-");
    const url = (name: string) => pathToFileURL(createRequire(import.meta.url).resolve(name)).href;
    const provider = PROVIDER.replace("API", url("@opentelemetry/api")).replaceAll(
      "SimpleSpanProcessor",
      "BatchSpanProcessor",
    );
    writeFileSync(join(dir, "provider.mjs"), provider.replace("SDK", url("@opentelemetry/sdk-trace-base")));
    const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "trace"];
    const env = { NODE_OPTIONS: `--import=${pathToFileURL(join(dir, "provider.mjs"))}` };
    const inserted = runCli([...kuzu, "insert", "facts", "-"], { input: JSON.stringify(FACTS), env });
    expect([inserted.code, inserted.err.match(/^span .*$/gm)]).toEqual([0, INSERT_SPANS]);
  });
});

await forEachStore("tracing", suite);
