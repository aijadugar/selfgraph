import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { OpenAIProvider } from "@ai-sdk/openai";
import { expect, test } from "vitest";
import type {
  CitationReport,
  Entities,
  EntityInput,
  ErrorFields,
  Insert,
  LLMClient,
  Maintenance,
  ObjectError,
  Relations,
  RetrievalResult,
  Schema,
  SelfGraphOptions,
} from "../src/index.js";
import { CypherStore, HydraDBStore, SelfGraph, settingsFromEnv } from "../src/index.js";

export async function typedCalls(graph: SelfGraph): Promise<[RetrievalResult, CitationReport]> {
  const ids = ["person:jane"] as const;
  const result = await graph.retrieve(null, { entity_ids: ids, strategy: "bfs", numbered: true });
  // @ts-expect-error Each record needs text to support a citation.
  await graph.checkCitations("Jane founded Acme [1].", [{ n: 1 }]);
  return [result, await graph.checkCitations("Jane founded Acme [1].", result)];
}

export async function typedInputs(graph: SelfGraph, openai: OpenAIProvider, client: LLMClient, id?: string) {
  const llm: SelfGraphOptions[] = [{ llm: openai("gpt-4o-mini") }, { llm: client }, { llm: "openai/gpt-4o-mini" }];
  // @ts-expect-error A misspelled LLM setting is not an AI SDK model or client.
  llm.push({ llm: { provider: "openai", modle: "gpt-4o-mini" } });
  // @ts-expect-error The action is rename, drop, or default.
  await graph.maintenance.migrateAttributes("Person", "renam", { from_key: "a", to_key: "b" });
  // @ts-expect-error An entity needs a type unless its id carries one.
  const untyped: EntityInput = { name: "Ann" };
  const fromId: EntityInput = { id: "person:ann", name: "Ann" };
  // @ts-expect-error Properties are JSON values.
  await graph.insert.facts({ entities: [{ type: "P", name: "x", properties: { at: new Date() } }] });
  await graph.entities.create("Ann", "Person", { id });
  await graph.entities.list({ type: id });
  await graph.entities.update("person:ann", { name: id, properties: undefined });
  await graph.entities.evidence("person:ann", { cursor: id });
  await graph.relations.certify("relation:1", { by: "ann", note: id });
  await graph.relations.versions("relation:1", { newest_first: undefined });
  await graph.preferences.versions("preference:1", { newest_first: undefined });
  await graph.maintenance.migrateAttributes("Person", "rename", { from_key: id, to_key: id, dry_run: undefined });
  await graph.maintenance.renameType("Person", "Human", { kind: undefined, dry_run: undefined });
  await graph.runCypher("RETURN 1", {}, { timeout: undefined, max_rows: undefined });
  await graph.code.commits(".", { revisions: id, limit: undefined });
  await graph.code.index(".", { limits: { files: undefined } });
  await graph.importSnapshot([], { replace: undefined });
  await graph.search("ann", { signal: undefined });
  await graph.entities.merge("person:ann", "person:bo", { note: id, actor: id, dry_run: undefined });
  await graph.entities.retype("person:ann", "Human", { dry_run: undefined });
  await graph.insert.facts({}, { replace_source: undefined, progress: undefined });
  await graph.insert.sync({}, { event_time: undefined, metadata: undefined });
  const opened = [
    SelfGraph.connect({ uri: id, level: id }),
    SelfGraph.fromEnv({ store: id }),
    settingsFromEnv({ uri: id }),
  ];
  const stores = [
    new CypherStore("bolt://h", { database: id, connectionTimeout: undefined }),
    new HydraDBStore("bolt://h", { tenant: id, read_timeout: undefined }),
  ];
  const people = { entities: [{ name: "Person" }] } as const;
  const schema: Schema = people;
  // @ts-expect-error A schema is read-only, so one declared as const fits.
  schema.version = "2";
  const parts: [Entities, Relations, Insert, Maintenance] = [
    graph.entities,
    graph.relations,
    graph.insert,
    graph.maintenance,
  ];
  const fields = (error: ObjectError): ErrorFields => error.toJSON();
  return [llm, untyped, fromId, schema, parts, fields, opened, stores] as const;
}

/**
 * Run tsc on the project and return the errors it reports in this file.
 *
 * @param flags (string[]): extra compiler flags.
 * @return (string): the error lines for this file, with the full output when tsc failed to run.
 */
function typeErrors(...flags: string[]): string {
  const require = createRequire(import.meta.url);
  const result = spawnSync(
    process.execPath,
    [require.resolve("typescript/bin/tsc"), "--noEmit", "-p", "tsconfig.json", ...flags],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8",
    },
  );
  if (result.error || result.status === null) return result.error?.message ?? result.stderr;
  return flags.length === 0 && result.status !== 0
    ? result.stdout + result.stderr
    : result.stdout
        .split("\n")
        .filter((line) => line.startsWith("test/publicTypes.test.ts"))
        .join("\n");
}

test("typechecks public retrieval and citation calls", () => {
  expect(typeErrors()).toBe("");
});

test.skipIf(process.getBuiltinModule?.("node:sqlite") === undefined)(
  "an undefined setting counts as not given",
  async () => {
    const unset = Object.fromEntries(Object.keys(settingsFromEnv({}, {})).map((key) => [key, undefined]));
    const settings = { ...unset, store: "sqlite", uri: ":memory:" };
    for (const graph of [SelfGraph.connect(settings), SelfGraph.fromEnv(settings)]) {
      expect([graph.namespace, graph.tiers.traversal]).toEqual(["default", "bfs"]);
      await graph.close();
    }
  },
);

test("typechecks optional options with exactOptionalPropertyTypes", () => {
  expect(typeErrors("--exactOptionalPropertyTypes")).toBe("");
});
