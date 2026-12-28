import { join } from "node:path";

import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { maintenanceLoop } from "../src/cli.js";
import { DEFAULT_SETTINGS, type PruneResult, type SelfGraph, type ValidationError } from "../src/index.js";
import { setLogger } from "../src/internal/log.js";
import { callTool, close, configure, maintenanceSchedule, startMaintenance } from "../src/mcp.js";
import { Maintenance, type PruneOptions } from "../src/resources/maintenance.js";
import { parseInterval } from "../src/validate.js";
import { buildCli, captureLog, freshGraphs, KUZU_SPEC, runCli, tempDir, tempKuzu } from "./helpers.js";

const open = freshGraphs(KUZU_SPEC, "mt_schedule");
const uri = tempKuzu("selfgraph-mt-schedule-");
afterEach(() => vi.restoreAllMocks());
beforeAll(buildCli);
afterAll(close);

/**
 * Make the next prune on any graph fail once, recording the arguments of every prune.
 *
 * @return (PruneOptions[]): the arguments of each prune, in call order.
 */
function flaky(): PruneOptions[] {
  const calls: PruneOptions[] = [];
  const prune = Maintenance.prototype.prune;
  vi.spyOn(Maintenance.prototype, "prune").mockImplementation(async function (this: Maintenance, options) {
    calls.push(options ?? {});
    if (calls.length === 1) throw new Error("store hiccup");
    return prune.call(this, options) as Promise<PruneResult>;
  });
  return calls;
}

it("logs a failed maintenance run and keeps going", async () => {
  const g: SelfGraph = open();
  await g.entities.create("Lonely", "Person");
  const calls = flaky();
  const lines = maintenanceLoop(g, 0.01, { orphaned: false, dry_run: true });
  try {
    const { result, logged } = await captureLog(() => lines.next());
    expect(result.value).toBe("prune dry_run=true entities=1 relations=0 retired_versions=0");
    expect(logged).toContain("warning: maintenance failed: Error: store hiccup");
  } finally {
    await lines.return(undefined);
  }
  expect([calls[1]!.orphaned, calls[1]!.retired_before, calls[1]!.dry_run]).toEqual([true, "30d", true]);
});

it("applies only the given prune criteria on each run", async () => {
  const g = open();
  await g.entities.create("Lonely", "Person");
  const lines = maintenanceLoop(g, 0.01, { orphaned: true, dry_run: false });
  try {
    expect([(await lines.next()).value, (await lines.next()).value]).toEqual([
      "prune dry_run=false entities=1 relations=0 retired_versions=0",
      "prune dry_run=false entities=0 relations=0 retired_versions=0",
    ]);
  } finally {
    await lines.return(undefined);
  }
});

it("logs a run past max_delete, deletes nothing, and runs again", async () => {
  const g = open();
  const lonely = await g.entities.create("Lonely", "Person");
  const logged: string[] = [];
  const previous = setLogger((message) => logged.push(message));
  const lines = maintenanceLoop(g, 0.01, { orphaned: true, max_delete: 0, dry_run: false });
  try {
    const next = lines.next();
    await vi.waitFor(() => expect(logged.length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(logged[0]).toMatch(/^maintenance failed: ValidationError: prune would delete 1 entities/);
    expect(await g.entities.get(lonely.id)).not.toBeNull();
    await g.entities.delete(lonely.id);
    expect((await next).value).toBe("prune dry_run=false entities=0 relations=0 retired_versions=0");
  } finally {
    setLogger(previous);
    await lines.return(undefined);
  }
});

it("fails a prune past --max-delete from the CLI and the MCP tool", async () => {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 10));
  const kuzu = ["--store", "kuzu", "--uri", join(tempDir("sg-prune-cli-"), "cli.kuzu")];
  const env = { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined };
  expect(runCli([...kuzu, "entity", "create", "--type", "T", "--name", "A", "--id", "t:a"], { env }).code).toBe(0);
  await pause();
  const cutoff = new Date().toISOString();
  const over = runCli([...kuzu, "maintenance", "prune", "--older-than", cutoff, "--max-delete", "0", "--apply"], {
    env,
  });
  expect(over.code).toBe(1);
  expect(over.err).toMatch(/^error\[delete_limit\]: prune would delete 1 entities/);
  expect(runCli([...kuzu, "entity", "get", "t:a"], { env }).code).toBe(0);
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: "mcp_prune_limit", tools: "all" });
  expect((await callTool("create_entity", { name: "A", type: "T", id: "t:a" })).isError).toBe(false);
  await pause();
  const args = { older_than: new Date().toISOString(), max_delete: 0, dry_run: false };
  const tool = await callTool("maintenance_prune", args);
  expect([tool.isError, tool.result]).toEqual([true, expect.objectContaining({ code: "delete_limit" })]);
});

it("reads an interval from 1m to 2w", () => {
  expect(parseInterval("6h", "every")).toBe(21600);
  for (const value of ["0m", "3w", "6", "1s"]) {
    const error = (() => {
      try {
        return parseInterval(value, "every");
      } catch (exc) {
        return exc as ValidationError;
      }
    })() as ValidationError;
    expect([error.code, error.field, error.message.split("\n")[0]]).toEqual([
      "invalid_argument",
      "every",
      `invalid every: '${value}' is not an interval from 1m to 2w such as 30m, 6h, or 1d`,
    ]);
  }
});

it("reads the server schedule from options, then the environment", () => {
  vi.stubEnv("SELFGRAPH_MAINTENANCE_EVERY", "");
  vi.stubEnv("SELFGRAPH_MAINTENANCE_PRUNE", "");
  const settings = { ...DEFAULT_SETTINGS };
  expect(maintenanceSchedule(settings, { maintenancePrune: '{"orphaned": true}' })).toBeNull();
  expect(maintenanceSchedule(settings, { maintenanceEvery: "1h" })).toEqual({
    seconds: 3600,
    prune: { orphaned: true, retired_before: "30d" },
  });
  vi.stubEnv("SELFGRAPH_MAINTENANCE_EVERY", "2d");
  vi.stubEnv("SELFGRAPH_MAINTENANCE_PRUNE", '{"older_than": "90d", "dry_run": false}');
  expect(maintenanceSchedule(settings, {})).toEqual({ seconds: 172800, prune: { older_than: "90d", dry_run: false } });
  const readOnly = { ...settings, read_only: true };
  for (const [prune, field, message] of [
    ["[]", "maintenance_prune", "maintenance_prune must be a JSON object"],
    [
      '{"dry_run": false}',
      "maintenance_prune",
      "a read-only server cannot apply maintenance; drop dry_run false from maintenance_prune",
    ],
    ['{"orphan": true}', "orphan", "unknown option 'orphan' for maintenance_prune; did you mean 'orphaned'?"],
  ]) {
    expect(() => maintenanceSchedule(readOnly, { maintenanceEvery: "1h", maintenancePrune: prune })).toThrow(
      expect.objectContaining({
        field,
        message: expect.stringContaining(message!),
      }),
    );
  }
  for (const [prune, message] of [
    ['{"min_relevance": 5}', "min_relevance must be"],
    ['{"older_than": "2s"}', "invalid older_than: '2s'"],
    ['{"orphaned": true, "max_delete": -1}', "max_delete must be >= 0, got -1"],
  ]) {
    expect(() => maintenanceSchedule(settings, { maintenanceEvery: "1h", maintenancePrune: prune })).toThrow(message);
  }
  expect(() => maintenanceSchedule(settings, { maintenanceEvery: "0m" })).toThrow("invalid maintenance_every: '0m'");
  vi.stubEnv("SELFGRAPH_MAINTENANCE_PRUNE", '{"orphan": true}');
  expect(() => maintenanceSchedule(settings, {})).toThrow(/ \(from SELFGRAPH_MAINTENANCE_PRUNE\)$/);
  vi.stubEnv("SELFGRAPH_MAINTENANCE_EVERY", "0m");
  expect(() => maintenanceSchedule(settings, {})).toThrow(/ \(from SELFGRAPH_MAINTENANCE_EVERY\)$/);
  vi.unstubAllEnvs();
});

it("keeps the server's maintenance going after a failed run and stops it on shutdown", async () => {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri });
  const calls = flaky();
  const written: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => written.push(String(chunk)) > 0);
  const stop = startMaintenance({ seconds: 0.01, prune: { orphaned: true } });
  await vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(3), { timeout: 10_000 });
  await stop();
  const stopped = calls.length;
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(calls.length).toBe(stopped);
  expect(written.slice(0, 2)).toEqual([
    "selfgraph mcp: maintenance failed: Error: store hiccup\n",
    "selfgraph mcp: prune dry_run=true entities=0 relations=0 retired_versions=0\n",
  ]);
});
