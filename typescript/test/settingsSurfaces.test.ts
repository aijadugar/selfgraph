import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildParser, main } from "../src/cli.js";
import { SelfGraph, type SelfGraphOptions } from "../src/client.js";
import { runStdio } from "../src/mcp.js";
import { type GraphSettings, SETTING_KEYS } from "../src/runtime.js";

vi.mock("../src/runtime.js", async (original) => ({
  ...(await original<typeof import("../src/runtime.js")>()),
  checkSettings: (settings: GraphSettings) => settings,
}));

vi.mock("../src/mcp.js", async (original) => ({
  ...(await original<typeof import("../src/mcp.js")>()),
  runStdio: vi.fn(async () => {}),
}));

const MCP_ONLY = ["read_only", "pin_namespace", "allow_remote_code", "tools"];
const HYDRADB_ONLY = ["tenant", "sub_tenant"];
const NOT_SETTINGS = [
  "llm",
  "extractor",
  "seeds",
  "embedder",
  "rerank",
  "reranker",
  "provider",
  "cypher_timeout",
  "cypher_max_rows",
] as const satisfies readonly (keyof SelfGraphOptions)[];
type Unlisted = Exclude<keyof SelfGraphOptions, keyof GraphSettings | (typeof NOT_SETTINGS)[number]>;
const EVERY_OPTION_LISTED: [Unlisted] extends [never] ? true : Unlisted = true;

const ENV = SETTING_KEYS.map((key) => `SELFGRAPH_${key.toUpperCase()}`);
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of ENV) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  vi.restoreAllMocks();
});

/**
 * Run the CLI and return the settings it hands to the graph or the MCP server, without connecting.
 *
 * @param argv (string[]): the CLI arguments.
 * @return (Promise<GraphSettings>): the settings of the run.
 */
async function reached(argv: string[]): Promise<GraphSettings> {
  let seen: GraphSettings | null = null;
  vi.spyOn(SelfGraph, "connect").mockImplementation((settings) => {
    seen = settings as GraphSettings;
    throw new Error("captured");
  });
  vi.mocked(runStdio).mockImplementation(async (settings) => {
    seen = settings ?? null;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  await main(argv);
  vi.restoreAllMocks();
  expect(seen, argv.join(" ")).not.toBeNull();
  return seen!;
}

it("mcp started on a terminal says on stderr that it serves over stdio", async () => {
  const lines: string[] = [];
  vi.mocked(runStdio).mockImplementation(async () => {});
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => lines.push(String(chunk)) > 0);
  const tty = process.stdin.isTTY;
  try {
    for (const on of [true, false]) {
      process.stdin.isTTY = on;
      await main(["--store", "neo4j", "mcp"]);
    }
  } finally {
    process.stdin.isTTY = tty;
  }
  expect(lines).toEqual([
    "selfgraph mcp: serving MCP over stdio, waiting for a client on stdin; run `selfgraph install` to set up an " +
      "agent that starts it\n",
  ]);
});

describe("graph settings surfaces", () => {
  it.each(SETTING_KEYS)("%s is a CLI flag and a SELFGRAPH_* variable for commands and mcp", async (key) => {
    const program = buildParser();
    const mcp = program.commands.find((c) => c.name() === "mcp")!;
    const flag = `--${key.replaceAll("_", "-")}`;
    const option = (MCP_ONLY.includes(key) ? mcp : program).options.find((o) => o.long === flag);
    expect(option, `GraphSettings.${key} has no CLI flag; add ${flag}`).toBeDefined();
    const value = option!.argChoices?.[0] ?? "1";
    const given = option!.isBoolean() ? [flag] : [flag, value];
    const store = key === "store" ? [] : ["--store", HYDRADB_ONLY.includes(key) ? "hydradb" : "neo4j"];
    for (const command of MCP_ONLY.includes(key) ? [["mcp"]] : [["init"], ["mcp"]]) {
      const settings = await reached([...store, ...command, ...given]);
      expect(settings[key as keyof GraphSettings], `${command} ${flag}`).toBe(option!.isBoolean() ? true : value);
      process.env[`SELFGRAPH_${key.toUpperCase()}`] = value;
      const fromEnv = await reached([...store, ...command]);
      expect(fromEnv[key as keyof GraphSettings], `${command} SELFGRAPH_${key.toUpperCase()}`).toBe(value);
      delete process.env[`SELFGRAPH_${key.toUpperCase()}`];
    }
  });

  it("lists every SelfGraph option that is not a graph setting", () => {
    expect(EVERY_OPTION_LISTED).toBe(true);
  });
});
