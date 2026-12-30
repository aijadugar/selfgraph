import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterAll, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/index.js";
import { buildServer, close, configure } from "../src/mcp.js";
import { TOOL_OUTPUTS } from "../src/mcpSpec.js";
import { tempKuzu, uniqueNs } from "./helpers.js";

const MODELS = new URL("../src/models.ts", import.meta.url);

/**
 * List the fields without JSDoc in an interface and every models.ts interface its fields reference.
 *
 * @param root (string): the interface to start from.
 * @return (string[]): one Interface.field entry per field without JSDoc.
 */
const undocumented = (root: string): string[] => {
  const file = ts.createSourceFile("models.ts", readFileSync(MODELS, "utf8"), ts.ScriptTarget.Latest, true);
  const interfaces = new Map(
    file.statements.filter(ts.isInterfaceDeclaration).map((node) => [node.name.text, node] as const),
  );
  const missing: string[] = [];
  const queue = [root];
  const seen = new Set(queue);
  for (const name of queue) {
    for (const member of interfaces.get(name)?.members ?? []) {
      if (!ts.isPropertySignature(member) || !member.type) continue;
      if (ts.getJSDocCommentsAndTags(member).length === 0) missing.push(`${name}.${member.name.getText(file)}`);
      const visit = (node: ts.Node): void => {
        const ref = ts.isTypeReferenceNode(node) ? node.typeName.getText(file) : "";
        if (interfaces.has(ref) && !seen.has(ref)) {
          seen.add(ref);
          queue.push(ref);
        }
        ts.forEachChild(node, visit);
      };
      visit(member.type);
    }
  }
  return missing;
};

it("documents every field of InsertResult, EntityMatch, and Page and nested result field with JSDoc from the Python descriptions", () => {
  for (const root of ["InsertResult", "EntityMatch", "Page"]) expect(undocumented(root)).toEqual([]);
});

const FACTS = {
  entities: [
    { name: "Ann", type: "Person" },
    { name: "Acme", type: "Company" },
  ],
  relations: [
    {
      from_entity: "person:ann",
      type: "WORKS_AT",
      to_entity: "company:acme",
      properties: { role: "engineer" },
      evidence: [{ source_id: "doc", quote: "Ann works at Acme." }],
    },
  ],
  preferences: [{ subject_entity: "person:ann", key: "employer", value_entity: "company:acme" }],
  decisions: [{ id: "decision:join", title: "Join Acme", actor_entity: "person:ann" }],
};

afterAll(close);

it("describes every MCP tool option, and typed results match the output schema the tool advertises", async () => {
  await configure({
    ...DEFAULT_SETTINGS,
    store: "kuzu",
    uri: tempKuzu("selfgraph-spec-"),
    namespace: uniqueNs("spec"),
    tools: "all",
    pin_namespace: false,
  });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { AjvJsonSchemaValidator } = await import("@modelcontextprotocol/sdk/validation/ajv");
  const server = await buildServer();
  const client = new Client({ name: "test", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    const { tools } = await client.listTools();
    const options = tools.flatMap((t) =>
      Object.entries(t.inputSchema.properties ?? {}).map(([name, prop]) => [`${t.name}.${name}`, prop] as const),
    );
    expect(options.length).toBeGreaterThan(300);
    expect(options.filter(([, prop]) => !(prop as { description?: string }).description).map(([id]) => id)).toEqual([]);
    const schemas = new Map(tools.map((t) => [t.name, t.outputSchema as Record<string, unknown>]));
    const typed = [...schemas].filter(([, schema]) => "anyOf" in schema).map(([name]) => name);
    expect(typed.sort()).toEqual(
      Object.keys(TOOL_OUTPUTS)
        .filter((name) => TOOL_OUTPUTS[name]!.$defs)
        .sort(),
    );
    expect(TOOL_OUTPUTS.run_cypher).toEqual({ type: "object", properties: { truncated: { type: "boolean" } } });
    const check = (name: string, value: unknown) =>
      new AjvJsonSchemaValidator().getValidator(schemas.get(name)!)(value).errorMessage;
    expect(check("get_entity", { result: { id: "person:ann" } })).toBeDefined();
    const called = new Set<string>();
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      called.add(name);
      const { structuredContent } = await client.callTool({ name, arguments: args });
      expect(check(name, structuredContent), name).toBeUndefined();
      return structuredContent as { items: Array<{ id: string }>; entities: unknown[] };
    };
    const text = { text: "Ann works at Acme.", source_id: "doc", facts: FACTS };
    expect((await call("insert_text", text)).entities).toEqual(["person:ann", "company:acme"]);
    const replaced = await call("upsert_text", { ...text, replace_source: true, full_result: true });
    expect(replaced.entities[0]).toHaveProperty("name");
    await call("insert_facts", { facts: FACTS });
    await call("upsert_facts", { facts: FACTS, full_result: true });
    await client.callTool({ name: "create_entity", arguments: { name: "Annie", type: "Person" } });
    const pair = { survivor_id: "person:ann", absorbed_id: "person:annie" };
    await client.callTool({ name: "merge_entities", arguments: pair });
    expect((await call("entity_merges", { id: "person:ann" })).items).toHaveLength(1);
    const rid = (await call("list_relations")).items[0]!.id;
    expect((await call("relation_evidence", { id: rid })).items).not.toHaveLength(0);
    const pid = (await call("list_preferences")).items[0]!.id;
    const calls: Array<[string, Record<string, unknown>]> = [
      ["get_entity", { id: "person:ann" }],
      ["get_entity", { id: "person:nobody" }],
      ["get_entity", { id: 5 }],
      ["list_entities", {}],
      ["list_entities", { type: "Nothing" }],
      ["find_entities", { name: "Ann" }],
      ["entity_evidence", { id: "person:ann" }],
      ["get_relation", { id: rid }],
      ["relation_versions", { id: rid }],
      ["get_preference", { id: pid }],
      ["preference_versions", { id: pid }],
      ["get_decision", { id: "decision:join" }],
      ["list_decisions", {}],
    ];
    for (const [name, args] of calls) await call(name, args);
    expect([...called].sort()).toEqual(typed.sort());
  } finally {
    await client.close();
    await server.close();
  }
});
