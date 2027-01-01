import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { SelfGraph, SQLiteStore } from "../src/index.js";
import { live, PY } from "./conformance/helpers.js";
import { sqliteIndex, sqliteTurn, type Turn } from "./conformance/ts_side.js";

const DIR = mkdtempSync(join(tmpdir(), "selfgraph-turns-"));
const SCRIPT = fileURLToPath(new URL("./conformance/py_side.py", import.meta.url));
const QUERIES = ["invoice retry policy", "Zürich office", "日本語 の 検索", "parseInvoiceLine \u{1f680}", "Mara Acme"];
const WORDS = "invoice retry policy owner Mara Acme Zürich office parseInvoiceLine error 日本語 検索 \u{1f680}".split(
  " ",
);

const STEPS: Record<number, [op: Turn[0], from: number]> = { 6: ["retire", 1], 7: ["erase", 3] };

/** Write a text no other step writes. @param i (number): the step. @return (string): a title, lines, and a table. */
const text = (i: number): string => {
  const line = (at: number): string =>
    Array.from({ length: 9 }, (_, j) => WORDS[(i * 7 + at * 5 + j * (1 + (i % 4))) % WORDS.length]).join(" ");
  return `# Part ${i}\n\n${[0, 1, 2, 3].map((at) => `${line(at)}.`).join("\n")}\n\n| a | b |\n| - | - |\n| ${line(4)} | ${i} |`;
};

/** Open a graph on a file. @param path (string): the file. @return (SelfGraph): the graph. */
const open = (path: string): SelfGraph =>
  new SelfGraph(new SQLiteStore(path), { namespace: "turns", extraction: "off" });

/** Open a file without a graph. @param path (string): the file. @return (DatabaseSync): the connection. */
const database = (path: string): DatabaseSync =>
  new (process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite")).DatabaseSync(path);

/** Make an empty graph file whose word index has a fixed salt. @param name (string): the file's name. @return (Promise<string>): its path. */
const salted = async (name: string): Promise<string> => {
  const path = join(DIR, `${name}-${Date.now()}.sqlite`);
  const g = open(path);
  await g.initialize();
  await g.close();
  const db = database(path);
  db.prepare("UPDATE passage_salt_v3 SET salt = ?").run(new Uint8Array(16).fill(7));
  db.close();
  return path;
};

/**
 * Start a Python process that keeps a graph open on a file and takes one step per line.
 *
 * @param path (string): the file.
 * @return ({ turn, close }): takes a step and gives the answers after it; ends the process.
 */
function python(path: string): { turn: (turn: Turn) => Promise<unknown>; close: () => Promise<void> } {
  const child = spawn(PY!, [SCRIPT, "sqlite_turns", path], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return {
    turn: async (turn) => {
      child.stdin.write(`${JSON.stringify(turn)}\n`);
      const { value, done } = await lines.next();
      if (done) throw new Error("the Python side stopped");
      return JSON.parse(value);
    },
    close: () => {
      child.stdin.end();
      return ended;
    },
  };
}

describe.skipIf(!PY || !live.get("sqlite"))("the word index of a file both SDKs write", () => {
  afterAll(() => rmSync(DIR, { recursive: true, force: true }));

  it("is the same whichever SDK builds it", async () => {
    const [tsPath, pyPath] = [await salted("ts"), await salted("py")];
    const g = open(tsPath);
    const other = python(pyPath);
    for (let i = 0; i < 12; i++) {
      const turn: Turn = i === 8 ? ["erase", "s3", "", QUERIES] : ["write", `s${i % 10}`, text(i), QUERIES];
      expect(await sqliteTurn(g, turn)).toEqual(await other.turn(turn));
    }
    await other.close();
    await g.close();
    const index = sqliteIndex(tsPath) as unknown[][];
    expect(index.map((rows) => rows.length > 5)).toEqual([true, true, true]);
    expect(index).toEqual(sqliteIndex(pyPath));
  }, 60_000);

  it("is the same after a load no question has read yet", async () => {
    const [tsPath, pyPath] = [await salted("ts-load"), await salted("py-load")];
    const g = open(tsPath);
    const other = python(pyPath);
    for (let i = 0; i < 140; i++) {
      const turn: Turn = ["write", `s${i}`, text(i), []];
      expect(await sqliteTurn(g, turn)).toEqual(await other.turn(turn));
      const waiting = await sqliteTurn(g, ["waits", "", tsPath, []]);
      expect(waiting.length).toBeLessThan(125);
      expect(waiting).toEqual(await other.turn(["waits", "", pyPath, []]));
    }
    await other.close();
    await g.close();
    const index = sqliteIndex(tsPath) as unknown[][];
    expect(index.map((rows) => rows.length >= 125)).toEqual([true, true, true]);
    expect(index).toEqual(sqliteIndex(pyPath));
  }, 60_000);

  it("answers alike in both processes after each of their writes", async () => {
    const path = join(DIR, `turns-${Date.now()}.sqlite`);
    const g = open(path);
    const other = python(path);
    const [mine, theirs] = [(turn: Turn) => sqliteTurn(g, turn), other.turn];
    const seen = new Set<string>();
    const [ts, py] = [
      [mine, theirs],
      [theirs, mine],
    ] as const;
    const order = [ts, py, py, ts, py, ts];
    for (let i = 0; i < 24; i++) {
      const [writer, reader] = order[i % order.length]!;
      const [op, from] = STEPS[i % 8] ?? ["write", 0];
      const answers = await writer([op, `s${(i - from) % 9}`, text(i), QUERIES]);
      expect(await reader(["read", "", "", QUERIES])).toEqual(answers);
      const fresh = open(path);
      expect(await sqliteTurn(fresh, ["read", "", "", QUERIES])).toEqual(answers);
      await fresh.close();
      seen.add(JSON.stringify(answers));
    }
    expect(seen.size).toBeGreaterThan(18);
    await other.close();
    await g.close();
  }, 60_000);
});
