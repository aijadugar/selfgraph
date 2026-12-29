import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";

import { DEFAULT_SETTINGS, KuzuStore, type LLMClient, SelfGraph } from "../src/index.js";
import { planInstall } from "../src/install.js";
import { buildServer, close, configure, TOOLS } from "../src/mcp.js";
import { tempDir, tempKuzu } from "./helpers.js";

const uri = tempKuzu("selfgraph-mcp-policy-");
const project = tempDir("selfgraph-mcp-memory-");
const SCHEMA = { entities: [{ name: "Person" }, { name: "Company" }], relations: [{ type: "WORKS_AT" }] };
const ROGUE = { entities: [{ id: "weapon:x", name: "X", type: "Weapon" }] };
const PEOPLE = [
  { id: "person:ann", name: "Ann", type: "Person" },
  { id: "company:acme", name: "Acme", type: "Company" },
];
const WORKS_AT = { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" };
const SIGNED = { by: "security-team", at: "2024-01-01T00:00:00Z" };
const CERTIFIED = { entities: PEOPLE, relations: [{ ...WORKS_AT, certifications: [SIGNED] }] };
const REPLACE = { text: "x", source_id: "doc2", replace_source: true, facts: { entities: [] } };
const needs = (needed: string, profile: string) =>
  `, so it needs the ${needed} tool profile or larger; this server serves the ${profile} profile`;

afterAll(close);

/**
 * Connect an in-memory MCP client to a strict-schema server with the given tool profile, in a fresh namespace.
 *
 * @param tools (string | null): the tools setting.
 * @param readOnly (boolean): whether the server is read-only.
 * @param over (Record<string, unknown>): settings that replace the defaults, such as namespace or schema.
 * @return (Promise<{ call: (name: string, args: Record<string, unknown>) => Promise<[boolean, Record<string, unknown>]>; destructive: () => Promise<Record<string, unknown>>; tools: () => Promise<Record<string, unknown>[]>; close: () => Promise<void> }>): the client helpers.
 */
async function connect(tools: string | null, readOnly = false, over: Record<string, unknown> = {}) {
  const namespace = `policy-${randomUUID().slice(0, 12)}`;
  const settings = { store: "kuzu", uri, namespace, tools, read_only: readOnly, schema: SCHEMA, schema_mode: "strict" };
  await configure({ ...DEFAULT_SETTINGS, ...settings, ...over });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = await buildServer();
  const client = new Client({ name: "test", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return {
    call: async (name: string, args: Record<string, unknown>): Promise<[boolean, Record<string, unknown>]> => {
      const res = await client.callTool({ name, arguments: args });
      return [res.isError === true, res.structuredContent as Record<string, unknown>];
    },
    destructive: async () =>
      Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t.annotations?.destructiveHint])),
    tools: async () => (await client.listTools()).tools,
    close: () => client.close(),
  };
}

describe("MCP write policy", () => {
  it("refuses arguments that loosen the server's policy in the core profile", async () => {
    const refused: [string, Record<string, unknown>, string, string][] = [
      [
        "insert_facts",
        { facts: ROGUE, schema_mode: "off" },
        "schema_mode",
        "schema_mode 'off' is looser than the server's 'strict'",
      ],
      [
        "insert_facts",
        { facts: ROGUE, schema: { entities: [{ name: "Weapon" }] } },
        "schema",
        "schema would replace the server's schema",
      ],
      ["insert_facts", { facts: CERTIFIED, event_time: "garbage" }, "facts", "facts.relations[0] lists certifications"],
      [
        "insert_text",
        { text: "Ann works at Acme.", facts: CERTIFIED },
        "facts",
        "facts.relations[0] lists certifications",
      ],
      ["insert_text", REPLACE, "replace_source", "replace_source can retire facts other writers stated"],
      [
        "insert_facts",
        { facts: { entities: [] }, source_id: "doc2", replace_source: true },
        "replace_source",
        "replace_source can retire facts other writers stated",
      ],
    ];
    const client = await connect(null);
    try {
      for (const [name, args, field, reason] of refused) {
        const [isError, body] = await client.call(name, args);
        expect(isError).toBe(true);
        expect(body).toMatchObject({ code: "profile_required", field });
        expect(body.error).toBe(reason + needs(field === "replace_source" ? "write" : "admin", "core"));
      }
      expect((await client.call("insert_facts", { facts: { entities: PEOPLE }, schema_mode: "strict" }))[0]).toBe(
        false,
      );
      expect((await client.destructive()).insert_text).toBe(false);
      expect((await client.destructive()).insert_facts).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("allows what larger profiles cover and rejects a future certification", async () => {
    const write = await connect("write");
    try {
      expect((await write.destructive()).insert_text).toBe(true);
      expect((await write.destructive()).insert_facts).toBe(true);
      expect((await write.call("insert_text", REPLACE))[0]).toBe(false);
      const replace = { facts: { entities: PEOPLE }, source_id: "doc3", replace_source: true };
      expect((await write.call("insert_facts", replace))[0]).toBe(false);
      const [isError, body] = await write.call("insert_facts", { facts: CERTIFIED });
      expect([isError, body.error]).toEqual([
        true,
        `facts.relations[0] lists certifications${needs("admin", "write")}`,
      ]);
    } finally {
      await write.close();
    }
    const admin = await connect("admin");
    try {
      expect((await admin.call("insert_facts", { facts: ROGUE, schema_mode: "off" }))[0]).toBe(false);
      expect((await admin.call("insert_facts", { facts: CERTIFIED }))[0]).toBe(false);
      const future = {
        ...CERTIFIED,
        relations: [{ ...WORKS_AT, certifications: [{ ...SIGNED, at: "2999-01-01T00:00:00Z" }] }],
      };
      const [isError, body] = await admin.call("insert_facts", { facts: future });
      expect([isError, body.code]).toEqual([true, "invalid_argument"]);
      expect(body.error).toContain("certification at must not be in the future");
    } finally {
      await admin.close();
    }
  });

  it("refuses contradiction arguments that retire other writers' relations in the core profile", async () => {
    const capped = { relations: [{ type: "WORKS_AT", from: { max_count: 1 } }] };
    const acme = { entities: PEOPLE, relations: [WORKS_AT] };
    const globex = {
      entities: [{ id: "company:globex", name: "Globex", type: "Company" }],
      relations: [{ ...WORKS_AT, to_entity: "company:globex" }],
    };
    const stronger = (mode: string) =>
      `contradiction '${mode}' is stronger than the server's 'warn' and can retire relations other writers stated`;
    const enforced =
      "schema sets a max_count that contradiction 'supersede' enforces by retiring relations other writers stated";
    const plain = { schema: null, schema_mode: null };
    const retired = async (namespace: string) => {
      const write = await connect("write", false, { ...plain, namespace });
      try {
        const [, body] = await write.call("list_relations", { include_invalidated: true });
        const items = body.items as { to_entity: string; invalidated_at?: string | null }[];
        return items.filter((r) => r.invalidated_at != null).map((r) => r.to_entity);
      } finally {
        await write.close();
      }
    };
    const namespace = `policy-${randomUUID().slice(0, 12)}`;
    const core = await connect(null, false, { ...plain, namespace });
    try {
      expect((await core.call("insert_facts", { facts: acme }))[0]).toBe(false);
      const refused: [Record<string, unknown>, string, string][] = [
        [{ contradiction: "supersede", schema: capped }, "contradiction", stronger("supersede")],
        [{ contradiction: "llm" }, "contradiction", stronger("llm")],
      ];
      for (const [args, field, reason] of refused) {
        const [isError, body] = await core.call("insert_facts", { facts: globex, ...args });
        expect(isError).toBe(true);
        expect(body).toMatchObject({ code: "profile_required", field });
        expect(body.error).toBe(reason + needs("write", "core"));
      }
      expect((await core.call("insert_facts", { facts: globex, contradiction: "off", schema: capped }))[0]).toBe(false);
    } finally {
      await core.close();
    }
    expect(await retired(namespace)).toEqual([]);
    const superseding = await connect(null, false, { ...plain, contradiction: "supersede" });
    try {
      expect((await superseding.call("insert_facts", { facts: acme, contradiction: "supersede" }))[0]).toBe(false);
      const [isError, body] = await superseding.call("insert_text", { text: "x", facts: globex, schema: capped });
      expect(isError).toBe(true);
      expect(body).toMatchObject({ code: "profile_required", field: "schema" });
      expect(body.error).toBe(enforced + needs("write", "core"));
      expect((await superseding.call("insert_facts", { facts: globex, schema: SCHEMA }))[0]).toBe(false);
    } finally {
      await superseding.close();
    }
    const other = `policy-${randomUUID().slice(0, 12)}`;
    const write = await connect("write", false, { ...plain, namespace: other });
    try {
      expect((await write.call("insert_facts", { facts: acme }))[0]).toBe(false);
      const args = { facts: globex, contradiction: "supersede", schema: capped };
      expect((await write.call("insert_facts", args))[0]).toBe(false);
    } finally {
      await write.close();
    }
    expect(await retired(other)).toEqual(["company:acme"]);
  });

  it("does not retire facts by finishing an incomplete version in the core profile", async () => {
    const text = "Ann works at Acme.";
    const left = ["thing:ann", "WORKS_AT", "thing:acme"];
    const args = { text, source_id: "doc", facts: { entities: [{ type: "Person", name: "Bo" }] } };
    for (const [tools, switched, kept] of [
      ["core", false, [left]],
      ["core", true, [left]],
      ["write", false, []],
    ] as const) {
      const namespace = `policy-${randomUUID().slice(0, 12)}`;
      let down = true;
      const llm: LLMClient = {
        async generate({ output }) {
          const fields = (output as unknown as { shape: object }).shape;
          if ("entities" in fields && down) throw new Error("entities pass down");
          const named = [
            { type: "Person", name: "Ann", aliases: [] },
            { type: "Company", name: "Acme", aliases: [] },
          ];
          const stated = [{ from_name: "Ann", type: "WORKS_AT", to_name: "Acme", properties: {}, event_time: null }];
          return { entities: named, relations: stated, preferences: [], decisions: [] } as never;
        },
      };
      const client = await connect(tools, false, { namespace, schema: null, schema_mode: null });
      const writer = new SelfGraph(new KuzuStore(uri), { namespace, llm, extraction: "llm" });
      const current = async () =>
        (await writer.relations.list()).items.map((r) => [r.from_entity, r.type, r.to_entity]);
      try {
        await writer.insert.text(text, { source_id: "doc" });
        if (switched)
          for (const name of [`${namespace}-other`, namespace])
            expect((await client.call("use_namespace", { namespace: name }))[0]).toBe(false);
        for (let i = 0; i < 2; i++) {
          expect((await client.call("insert_text", args))[0]).toBe(false);
          expect(await current()).toEqual(kept);
        }
        expect(await writer.entities.get("person:bo")).not.toBeNull();
        if (tools === "write") continue;
        down = false;
        await writer.insert.text(text, { source_id: "doc" });
        expect(await current()).toEqual([["person:ann", "WORKS_AT", "company:acme"]]);
      } finally {
        await client.close();
        await writer.close();
      }
    }
  });

  it("finishes an incomplete version in the core profile when the call restates every fact", async () => {
    const text = "Bo knows Cy.";
    const facts = {
      entities: [
        { type: "Person", name: "X" },
        { type: "Person", name: "Y" },
      ],
      relations: [
        { from_entity: "thing:bo", type: "KNOWS", to_entity: "thing:cy" },
        { from_entity: "person:x", type: "KNOWS", to_entity: "person:y" },
      ],
    };
    const partial = { ...facts, relations: facts.relations.slice(1) };
    const both = [
      ["person:x", "KNOWS", "person:y"],
      ["thing:bo", "KNOWS", "thing:cy"],
    ];
    const namespace = `policy-${randomUUID().slice(0, 12)}`;
    let down = true;
    const llm: LLMClient = {
      async generate({ output }) {
        const fields = (output as unknown as { shape: object }).shape;
        if ("entities" in fields && down) throw new Error("entities pass down");
        const named = [
          { type: "Thing", name: "Bo", aliases: [] },
          { type: "Thing", name: "Cy", aliases: [] },
        ];
        const stated = [{ from_name: "Bo", type: "KNOWS", to_name: "Cy", properties: {}, event_time: null }];
        return { entities: named, relations: stated, preferences: [], decisions: [] } as never;
      },
    };
    const client = await connect("core", false, { namespace, schema: null, schema_mode: null });
    const writer = new SelfGraph(new KuzuStore(uri), { namespace, llm, extraction: "llm" });
    const current = async () => (await writer.relations.list()).items.map((r) => [r.from_entity, r.type, r.to_entity]);
    try {
      await writer.insert.text(text, { source_id: "doc" });
      for (const given of [partial, facts]) {
        expect((await client.call("insert_text", { text, source_id: "doc", facts: given }))[0]).toBe(false);
        expect(await current()).toEqual(both);
      }
      down = false;
      await writer.insert.text(text, { source_id: "doc" });
      expect(await current()).toEqual(both);
    } finally {
      await client.close();
      await writer.close();
    }
  });

  it("does not change a stored decision in the core profile", async () => {
    const decision = { id: "decision:db", title: "Pick a database" };
    const first = { ...decision, status: "active" as const, outcome_entity: "company:acme" };
    const change = { ...decision, status: "reversed", outcome_entity: "person:ann", summary: "Cheaper" };
    for (const [tools, moves] of [
      ["core", false],
      ["core", true],
      ["write", false],
    ] as const) {
      const namespace = `policy-${randomUUID().slice(0, 12)}`;
      const client = await connect(tools, false, { namespace, schema: null, schema_mode: null });
      const writer = new SelfGraph(new KuzuStore(uri), { namespace });
      try {
        await writer.insert.facts({ entities: PEOPLE, decisions: [first] });
        for (const to of moves ? [`${namespace}-other`, namespace] : [])
          expect((await client.call("use_namespace", { namespace: to }))[0]).toBe(false);
        const [failed, out] = await client.call("insert_facts", { facts: { decisions: [change, change] } });
        const stored = (await writer.decisions.get("decision:db"))!;
        expect([failed, stored.summary]).toEqual([false, "Cheaper"]);
        const warned = ((out.warnings ?? []) as { code: string; message: string }[]).map((w) => [w.code, w.message]);
        if (tools === "write") {
          expect([stored.status, stored.outcome_entity, warned]).toEqual(["reversed", "person:ann", []]);
          continue;
        }
        expect([stored.status, stored.outcome_entity]).toEqual(["active", "company:acme"]);
        const message =
          "decision decision:db keeps its stored outcome_entity, status, because the core tool profile cannot change a stored decision";
        expect(warned).toEqual([
          ["stored_kept", message],
          ["stored_kept", message],
        ]);
      } finally {
        await client.close();
        await writer.close();
      }
    }
  });

  it("install memory names only tools and arguments the installed server serves", async () => {
    const every = new Set(TOOLS.map((t) => t.name));
    const calls: Record<string, Record<string, unknown>> = {
      insert_text: { text: "Ann prefers MySQL.", source_id: "note:db", facts: { entities: [] } },
    };
    const configs: [string | null, boolean][] = [
      [null, false],
      ["write", false],
      ["admin", false],
      [null, true],
      ["write", true],
    ];
    for (const [tools, readOnly] of configs) {
      const changes = planInstall(["codex"], {
        user: false,
        remove: false,
        command: "selfgraph",
        args: ["mcp"],
        settings: {},
        cwd: project,
        home: project,
        tools,
        readOnly,
      });
      const memory = changes.find((c) => c.shown === "AGENTS.md")!.text!;
      expect(memory.includes("`replace_source: true`"), memory).toBe(tools !== null && !readOnly);
      const client = await connect(tools ?? "core", readOnly);
      try {
        const served = new Map((await client.tools()).map((t) => [t.name as string, t]));
        for (const bullet of memory.split("\n- ")) {
          const named = [...bullet.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
          const toolsNamed = named.filter((name) => every.has(name));
          for (const tool of toolsNamed) expect(served.has(tool), `${tools} ${readOnly} ${bullet}`).toBe(true);
          for (const [arg, value] of named.filter((n) => /^\w+: .+$/.test(n)).map((n) => n.split(": ", 2))) {
            const tool = toolsNamed[0]!;
            const schema = served.get(tool)!.inputSchema as { properties: Record<string, unknown> };
            expect(Object.keys(schema.properties), bullet).toContain(arg);
            const [isError, body] = await client.call(tool, { ...calls[tool], [arg!]: JSON.parse(value!) });
            expect(isError, JSON.stringify(body)).toBe(false);
          }
        }
      } finally {
        await client.close();
      }
    }
  });

  it("install memory without an LLM saves decisions and preferences from its example", async () => {
    const note =
      "We decided to use Postgres for billing because the team already runs it. Ana prefers short PR descriptions.";
    for (const tools of [null, "write"]) {
      const options = { user: false, remove: false, command: "selfgraph", args: ["mcp"], settings: {}, tools };
      const changes = planInstall(["codex"], { ...options, cwd: project, home: project, readOnly: false });
      const memory = changes.find((c) => c.shown === "AGENTS.md")!.text!;
      expect([memory.includes("`tiers.extraction`"), memory.includes("`insert_facts`")]).toEqual([true, true]);
      const facts = JSON.parse(memory.match(/`(\{.*?\})`/)?.[1] ?? "null");
      facts.entities.push({ id: "tool:node.js", type: "Tool", name: "Node.js" });
      facts.preferences.push({ subject_entity: "person:ana", key: "runtime", value_entity: "tool:node.js" });
      const client = await connect(tools ?? "core", false, { schema: null, schema_mode: DEFAULT_SETTINGS.schema_mode });
      try {
        const [, plain] = await client.call("insert_text", { text: note, source_id: "note:plain" });
        expect((plain.tiers as Record<string, string>).extraction).not.toBe("llm");
        for (const [tool, args] of [
          ["insert_text", { text: note, source_id: "note:billing-db", facts }],
          ["insert_facts", { facts, source_id: "note:billing-facts" }],
        ] as const) {
          const [isError, body] = await client.call(tool, args);
          const counts = body.counts as Record<string, number>;
          expect([isError, counts?.preferences, counts?.decisions], JSON.stringify(body)).toEqual([false, 2, 1]);
        }
      } finally {
        await client.close();
      }
    }
  });
});
