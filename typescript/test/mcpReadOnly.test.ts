import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DEFAULT_SETTINGS, ValidationError } from "../src/index.js";
import {
  buildServer,
  callTool,
  close,
  configure,
  INSTRUCTIONS,
  READ_ONLY_INSTRUCTIONS,
  servedTools,
  TOOLS,
} from "../src/mcp.js";
import { checkSettings, type GraphSettings, settingsFromEnv } from "../src/runtime.js";
import { buildCli, CLI, cliError, runCli, tempKuzu } from "./helpers.js";

const uri = tempKuzu("selfgraph-mcp-ro-");
const listed = tempKuzu("selfgraph-mcp-ro-list-");
const READ_ONLY_MESSAGE = "read_only must be true or false (1, true, yes, on, 0, false, no, off), got";
const TOOLS_MESSAGE = "tools must be one of core, write, admin, all, got";
const PIN_MESSAGE = "pin_namespace must be true or false (1, true, yes, on, 0, false, no, off), got";
const CORE = [
  "check_answerable",
  "check_citations",
  "check_readiness",
  "find_entities",
  "find_path",
  "graph_diff",
  "insert_facts",
  "insert_text",
  "list_namespaces",
  "neighbors",
  "retrieve",
  "search",
  "use_namespace",
];

afterAll(close);

/**
 * Connect an in-memory MCP client to a server built with the given read_only and tools settings.
 *
 * @param readOnly (boolean | string | null): the read_only setting.
 * @param tools (string | null): the tools setting.
 * @param over (Partial<GraphSettings>): other settings, such as namespace and pin_namespace.
 * @return (Promise<import("@modelcontextprotocol/sdk/client/index.js").Client>): the connected client.
 */
async function connect(
  readOnly: boolean | string | null,
  tools: string | null = "all",
  over: Partial<GraphSettings> = {},
) {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, read_only: readOnly, tools, ...over });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = await buildServer();
  const client = new Client({ name: "test", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return client;
}

describe("read-only MCP server", () => {
  beforeAll(buildCli);

  it("takes booleans and truthy words and rejects anything else", () => {
    const parsed = (value: boolean | string | null) =>
      checkSettings({ ...DEFAULT_SETTINGS, read_only: value }).read_only;
    for (const [value, expected] of [
      [null, false],
      [true, true],
      [false, false],
      ["", false],
      [" Yes ", true],
      ["ON", true],
      ["1", true],
      ["true", true],
      ["0", false],
      ["false", false],
      ["no", false],
      ["off", false],
    ] as const) {
      expect(parsed(value)).toBe(expected);
    }
    expect(checkSettings(settingsFromEnv({}, { SELFGRAPH_READ_ONLY: "1" })).read_only).toBe(true);
    for (const bad of ["maybe", "2", 1]) {
      let caught: unknown;
      try {
        parsed(bad as string);
      } catch (exc) {
        caught = exc;
      }
      expect(caught).toBeInstanceOf(ValidationError);
      expect(caught).toMatchObject({ code: "invalid_setting", field: "read_only" });
      expect((caught as Error).message).toBe(`${READ_ONLY_MESSAGE} ${typeof bad === "string" ? `'${bad}'` : bad}`);
    }
  });

  it("lists only the reads, refuses writes as not served, and says it is read-only", async () => {
    const full = await connect(null, "all", { uri: listed });
    expect((await full.listTools()).tools).toHaveLength(69);
    expect(full.getInstructions()).toBe(INSTRUCTIONS);
    expect((await full.callTool({ name: "check_readiness", arguments: {} })).isError).toBeFalsy();
    await full.close();
    const client = await connect("true", "all", { uri: listed });
    try {
      const tools = (await client.listTools()).tools;
      const names = new Set(tools.map((t) => t.name));
      expect(names.size).toBe(32);
      for (const name of ["list_namespaces", "retrieve", "check_citations"]) expect(names.has(name)).toBe(true);
      for (const name of [
        "insert_facts",
        "create_entity",
        "maintenance_decay",
        "certify_relation",
        "sync_folder",
        "maintenance_rename_type",
        "maintenance_migrate_attributes",
      ]) {
        expect(names.has(name)).toBe(false);
      }
      expect(tools.every((t) => t.annotations?.readOnlyHint === true || t.name === "use_namespace")).toBe(true);
      expect(client.getInstructions()).toBe(READ_ONLY_INSTRUCTIONS);
      expect(READ_ONLY_INSTRUCTIONS).toContain("check_answerable");
      expect(READ_ONLY_INSTRUCTIONS).toContain("read-only");
      expect(INSTRUCTIONS).toContain("insert_text");
      expect(READ_ONLY_INSTRUCTIONS).not.toContain("insert_text");
      for (const name of ["insert_facts", "delete_entity", "maintenance_prune"]) {
        const res = await client.callTool({ name, arguments: {} });
        expect(res.isError).toBe(true);
        expect(res.structuredContent).toMatchObject({
          error: `tool '${name}' is not served: this server is read-only; restart it without --read-only (or SELFGRAPH_READ_ONLY) to write`,
          code: "tool_not_served",
          field: "read_only",
        });
      }
      const ready = await client.callTool({ name: "check_readiness", arguments: {} });
      expect(ready.structuredContent).toMatchObject({ reachable: true });
    } finally {
      await client.close();
    }
  });

  it.each(["sqlite", "kuzu"])("refuses a missing %s store and creates nothing", async (store) => {
    const dir = mkdtempSync(join(tmpdir(), "selfgraph-mcp-ro-missing-"));
    const path = join(dir, `typo.${store}`);
    const client = await connect("true", "all", { store, uri: path });
    try {
      const res = await client.callTool({ name: "check_readiness", arguments: {} });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: `no store exists at '${path}'; read-only mode opens an existing store and never creates one`,
        code: "database_not_found",
        field: "uri",
      });
      expect((res.structuredContent as { hint: string }).hint).toMatch(
        /^The database named in the connection settings/,
      );
      expect(existsSync(path)).toBe(false);
    } finally {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves the reads from the CLI flag and rejects a bad variable before any command", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const client = new Client({ name: "test", version: "0" });
    const args = [
      CLI,
      "--store",
      "kuzu",
      "--uri",
      tempKuzu("selfgraph-mcp-ro-cli-"),
      "mcp",
      "--read-only",
      "--tools",
      "all",
    ];
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args, env: { ...process.env } as Record<string, string> }),
    );
    try {
      expect((await client.listTools()).tools).toHaveLength(32);
      expect(client.getInstructions()).toBe(READ_ONLY_INSTRUCTIONS);
    } finally {
      await client.close();
    }
    for (const command of ["version", "mcp"]) {
      const res = runCli(["--store", "kuzu", "--uri", uri, command], { env: { SELFGRAPH_READ_ONLY: "maybe" } });
      expect([res.code, res.err]).toEqual([
        2,
        cliError(
          "invalid_setting",
          `${READ_ONLY_MESSAGE} 'maybe' (from SELFGRAPH_READ_ONLY)`,
          `selfgraph ${command}`,
          "read_only",
        ),
      ]);
    }
  });
});

describe("MCP namespace pin", () => {
  beforeAll(buildCli);

  it("follows read_only unless pin_namespace is set and rejects a bad value", () => {
    const parsed = (read_only: string | null, pin_namespace: string | null) =>
      checkSettings({ ...DEFAULT_SETTINGS, read_only, pin_namespace }).pin_namespace;
    expect([
      parsed(null, null),
      parsed("1", null),
      parsed("1", ""),
      parsed("1", " \t"),
      parsed("1", "off"),
      parsed(null, " Yes "),
    ]).toEqual([false, true, true, true, false, true]);
    expect(() => parsed(null, "maybe")).toThrow(`${PIN_MESSAGE} 'maybe'`);
    const res = runCli(["--store", "kuzu", "--uri", uri, "mcp"], { env: { SELFGRAPH_PIN_NAMESPACE: "maybe" } });
    expect([res.code, res.err]).toEqual([
      2,
      cliError(
        "invalid_setting",
        `${PIN_MESSAGE} 'maybe' (from SELFGRAPH_PIN_NAMESPACE)`,
        "selfgraph mcp",
        "pin_namespace",
      ),
    ]);
  });

  it("hides the other namespaces and the tools that reach them", async () => {
    const pub = `pub-${Date.now()}`;
    const secret = `secret-${Date.now()}`;
    for (const [namespace, name] of [
      [pub, "Ann"],
      [secret, "Boss"],
    ] as const) {
      await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace, tools: "all" });
      const facts = { entities: [{ name, type: "Person" }] };
      expect((await callTool("insert_facts", { facts })).isError).toBe(false);
    }
    const pinned = await connect("true", "admin", { namespace: pub });
    try {
      const names = (await pinned.listTools()).tools.map((t) => t.name);
      expect(names).toContain("list_namespaces");
      expect(names.filter((n) => n === "use_namespace" || n === "run_cypher")).toEqual([]);
      const listed = (await pinned.callTool({ name: "list_namespaces", arguments: {} })).structuredContent as {
        active: string;
        namespaces: { namespace: string }[];
      };
      expect([listed.active, listed.namespaces.map((n) => n.namespace)]).toEqual([pub, [pub]]);
      for (const [name, args] of [
        ["use_namespace", { namespace: secret }],
        ["run_cypher", { query: "RETURN 1" }],
      ] as const) {
        const res = await pinned.callTool({ name, arguments: args });
        expect(res.isError).toBe(true);
        expect(res.structuredContent).toMatchObject({
          error: `tool '${name}' is not served: this server is pinned to its namespace; restart it with --no-pin-namespace (or SELFGRAPH_PIN_NAMESPACE=0) to switch`,
          code: "tool_not_served",
          field: "pin_namespace",
        });
      }
    } finally {
      await pinned.close();
    }
    const open = await connect("true", "admin", { namespace: pub, pin_namespace: "off" });
    try {
      const names = (await open.listTools()).tools.map((t) => t.name);
      expect(names).toEqual(expect.arrayContaining(["use_namespace", "run_cypher"]));
      const listed = (await open.callTool({ name: "list_namespaces", arguments: {} })).structuredContent as {
        namespaces: { namespace: string }[];
      };
      expect(listed.namespaces.map((n) => n.namespace)).toEqual(expect.arrayContaining([pub, secret]));
    } finally {
      await open.close();
    }
  });

  it("does not name similar namespaces when pinned", async () => {
    const held = `Proj-A-${Date.now()}`;
    const namespace = held.toLowerCase().replaceAll("-", "_");
    const writer = await connect(null, "all", { namespace: held });
    const facts = { entities: [{ name: "Ann", type: "Person" }] };
    expect((await writer.callTool({ name: "insert_facts", arguments: { facts } })).isError).toBeFalsy();
    await writer.close();
    for (const [readOnly, pin, named] of [
      [null, "on", false],
      ["true", null, false],
      ["true", "off", true],
    ] as const) {
      const client = await connect(readOnly, "all", { namespace, pin_namespace: pin });
      try {
        const ready = await client.callTool({ name: "check_readiness", arguments: {} });
        expect((ready.structuredContent as { lint?: unknown[] }).lint ?? []).toEqual(
          named ? [{ code: "similar_namespace", severity: "warning", count: 1, sample: [held] }] : [],
        );
        const found = (await client.callTool({ name: "retrieve", arguments: { query: "Ann" } })).structuredContent;
        const { reason, similar } = found as { reason: string; similar?: string[] };
        expect([reason, similar]).toEqual(["empty_graph", named ? [held] : undefined]);
      } finally {
        await client.close();
      }
    }
  });

  it("takes --pin-namespace and --no-pin-namespace on the CLI", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    for (const [flags, count] of [
      [["--read-only", "--no-pin-namespace"], 34],
      [["--pin-namespace"], 67],
    ] as const) {
      const client = new Client({ name: "test", version: "0" });
      const args = [CLI, "--store", "kuzu", "--uri", tempKuzu("selfgraph-mcp-pin-cli-"), "mcp", ...flags];
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [...args, "--tools", "all"],
          env: { ...process.env } as Record<string, string>,
        }),
      );
      try {
        expect((await client.listTools()).tools).toHaveLength(count);
      } finally {
        await client.close();
      }
    }
  });
});

describe("MCP tool profiles", () => {
  beforeAll(buildCli);

  it("parses the tools setting and rejects an unknown profile", () => {
    const parsed = (value: string | null) => checkSettings({ ...DEFAULT_SETTINGS, tools: value }).tools;
    for (const [value, expected] of [
      [null, "core"],
      ["", "core"],
      [" ALL ", "all"],
      ["write", "write"],
    ] as const) {
      expect(parsed(value)).toBe(expected);
    }
    expect(checkSettings(settingsFromEnv({}, { SELFGRAPH_TOOLS: "admin" })).tools).toBe("admin");
    for (const bad of ["everything", 1]) {
      let caught: unknown;
      try {
        parsed(bad as string);
      } catch (exc) {
        caught = exc;
      }
      expect(caught).toMatchObject({ code: "invalid_setting", field: "tools" });
      expect((caught as Error).message).toBe(`${TOOLS_MESSAGE} ${typeof bad === "string" ? `'${bad}'` : bad}`);
    }
  });

  it("nests the profiles, keeps the aliases for all, and serves core by default", async () => {
    const names = (readOnly: boolean, tools: string) => servedTools(readOnly, tools).map((t) => t.name);
    expect(names(false, "core").sort()).toEqual(CORE);
    expect(names(true, "core").sort()).toEqual(CORE.filter((n) => !n.startsWith("insert_")));
    expect(names(false, "all")).toEqual(TOOLS.map((t) => t.name));
    for (const [smaller, larger] of [
      ["core", "write"],
      ["write", "admin"],
      ["admin", "all"],
    ]) {
      expect(names(false, larger)).toEqual(expect.arrayContaining(names(false, smaller)));
    }
    expect(names(false, "write")).toContain("create_entity");
    expect(names(false, "write")).toContain("retype_entity");
    expect(names(false, "core")).not.toContain("retype_entity");
    expect(names(false, "write")).not.toContain("maintenance_prune");
    expect(names(false, "admin")).toEqual(
      expect.arrayContaining(["maintenance_prune", "run_cypher", "certify_relation"]),
    );
    expect(names(false, "admin")).not.toContain("upsert_text");
    const client = await connect(null, null);
    try {
      expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(CORE);
      const res = await client.callTool({ name: "upsert_facts", arguments: {} });
      expect(res.structuredContent).toMatchObject({
        error: "unknown tool 'upsert_facts'; call insert_facts, which does the same",
        code: "invalid_argument",
      });
    } finally {
      await client.close();
    }
  });

  it("names only served tools in descriptions and names the profile for an unknown tool", async () => {
    const every = TOOLS.map((t) => t.name);
    for (const profile of ["core", "write", "admin", "all"]) {
      const served = servedTools(false, profile);
      const names = new Set(served.map((t) => t.name));
      const named = served.flatMap((t) => every.filter((w) => !names.has(w) && t.description.includes(w)));
      expect(named).toEqual([]);
    }
    for (const [tools, name, profile] of [
      ["core", "get_entity", "write"],
      ["write", "run_cypher", "admin"],
      ["admin", "upsert_text", null],
    ] as const) {
      const client = await connect(null, tools);
      try {
        const res = await client.callTool({ name, arguments: {} });
        expect(res.structuredContent).toMatchObject(
          profile
            ? {
                error: `unknown tool '${name}'; the ${profile} profile serves it: pass --tools ${profile} (or SELFGRAPH_TOOLS=${profile})`,
                code: "invalid_argument",
                field: "tools",
              }
            : { error: "unknown tool 'upsert_text'; call insert_text, which does the same" },
        );
      } finally {
        await client.close();
      }
    }
  });

  it("names the flag and the larger profile when a read-only or pinned core server needs both", async () => {
    const client = await connect("true", null);
    try {
      for (const [name, flag, field, profile, verb] of [
        [
          "create_entity",
          "read-only; restart it without --read-only (or SELFGRAPH_READ_ONLY)",
          "read_only",
          "write",
          "write",
        ],
        [
          "maintenance_prune",
          "read-only; restart it without --read-only (or SELFGRAPH_READ_ONLY)",
          "read_only",
          "admin",
          "write",
        ],
        [
          "run_cypher",
          "pinned to its namespace; restart it with --no-pin-namespace (or SELFGRAPH_PIN_NAMESPACE=0)",
          "pin_namespace",
          "admin",
          "switch",
        ],
      ] as const) {
        const res = await client.callTool({ name, arguments: {} });
        expect(res.structuredContent).toMatchObject({
          error: `tool '${name}' is not served: this server is ${flag} and with --tools ${profile} (or SELFGRAPH_TOOLS=${profile}) to ${verb}`,
          code: "tool_not_served",
          field,
        });
      }
    } finally {
      await client.close();
    }
  });

  it("serves a profile from the CLI flag and rejects a bad variable before any command", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const client = new Client({ name: "test", version: "0" });
    const args = [CLI, "--store", "kuzu", "--uri", tempKuzu("selfgraph-mcp-tools-cli-"), "mcp", "--tools", "write"];
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args, env: { ...process.env } as Record<string, string> }),
    );
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(
        servedTools(false, "write").map((t) => t.name),
      );
    } finally {
      await client.close();
    }
    for (const command of ["version", "mcp"]) {
      const res = runCli(["--store", "kuzu", "--uri", uri, command], { env: { SELFGRAPH_TOOLS: "every" } });
      expect([res.code, res.err]).toEqual([
        2,
        cliError("invalid_setting", `${TOOLS_MESSAGE} 'every' (from SELFGRAPH_TOOLS)`, `selfgraph ${command}`, "tools"),
      ]);
    }
  });
});
