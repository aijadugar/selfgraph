import { EventEmitter, once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { doctorReport } from "../src/doctor.js";
import { HydraDBCloudStore, TransientError } from "../src/index.js";
import { checkSettings, DEFAULT_SETTINGS } from "../src/runtime.js";

const KEY = "sk-test-secret";

interface Sent {
  to: unknown[];
  size: number;
  query: string;
  params: Record<string, unknown>;
}
type Answer = () => [number | null, unknown];

const servers: Server[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

/**
 * Start a local query API and a store on it; a null status drops the connection.
 *
 * @param answer (Answer): the status and reply for each request.
 * @return (object): the requests received, the server and the store.
 */
async function api(answer: Answer) {
  const sent: Sent[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const request = JSON.parse(raw.toString());
    const to = [req.url, req.headers.authorization, request.database, request.collection];
    sent.push({ ...request, to, size: raw.length });
    const [status, reply] = answer();
    if (status === null) req.socket.destroy();
    else res.writeHead(status).end(JSON.stringify(reply));
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const uri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { sent, server, store: new HydraDBCloudStore("acme", { api_key: KEY, uri }) };
}

const rows = (...data: unknown[]): [number, unknown] => [200, { success: true, data }];

describe("HydraDBCloudStore", () => {
  it("projects a node's properties and keeps its own id", async () => {
    const { sent, store } = await api(() => rows({ n: { id: "person:ann", name: "Ann", _keys: ["ann"] } }));
    expect(await store.getNode("default", "Entity", "person:ann")).toEqual({ id: "person:ann", name: "Ann" });
    expect(sent[0]!.to).toEqual(["/byog/query", `Bearer ${KEY}`, "acme", "selfgraph"]);
  });

  it("is read by doctor, which creates no index", async () => {
    const { sent, server } = await api(() => rows());
    const uri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const settings = { ...DEFAULT_SETTINGS, store: "hydradb-cloud", uri, database: "acme", auth: KEY };
    const report = await doctorReport(settings);
    expect(report.checks.find((check) => check.name === "store")?.status).toBe("ok");
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.filter((r) => /CREATE|MERGE/.test(r.query))).toEqual([]);
  });

  it("splits a write over the request limit", async () => {
    const { sent, store } = await api(() => rows());
    const ids = Array.from({ length: 20 }, (_, i) => `c${i}`);
    await store.upsertNodes(
      "default",
      "Chunk",
      ids.map((id) => [id, { id, text: "é".repeat(20_000) }]),
    );
    expect(sent.flatMap((r) => (r.params.rows as { id: string }[]).map((row) => row.id))).toEqual(ids);
    expect(sent.length).toBeGreaterThan(1);
    expect(Math.max(...sent.map((r) => r.size))).toBeLessThanOrEqual(256 * 1024);
  });

  it.each([
    [0, "store_unreachable", false],
    [400, "cypher_run_limit", false],
    [401, "store_auth_failed", false],
    [402, "plan_limit", false],
    [403, "store_auth_failed", false],
    [404, "database_not_found", false],
    [413, "write_too_large", false],
    [429, "store_busy", true],
    [500, "store_busy", true],
    [null, "connection_lost", true],
  ])("gives HTTP %s the code %s and never shows the key", async (status, code, transient) => {
    const message = "over the execution time budget";
    const { server, store } = await api(() => [status, { detail: { error_code: "X", message } }]);
    if (status === 0) await new Promise((closed) => server.close(closed));
    const exc = await store.getNode("default", "Entity", "x").catch((e) => e);
    expect(exc.code).toBe(code);
    expect(exc instanceof TransientError).toBe(transient);
    if (status) expect(exc.message).toContain(message);
    expect(inspect([exc, store], { depth: 9 })).not.toContain(KEY);
  });

  it("waits for the write lease and frees it", async () => {
    const free = [false, true];
    const { sent, store } = await api(() => (free.shift() ? rows({ holder: "me" }) : rows()));
    const write = () => store.transaction((tx) => tx.upsertNode("default", "Entity", "x", { id: "x" }));
    await write();
    const holders = [sent[0], sent[1], sent.at(-1)].map((r) => r!.params.holder);
    expect(new Set(holders).size).toBe(1);
    expect(sent.at(-1)!.query).toMatch(/l.until = 0$/);
    vi.useFakeTimers({ toFake: ["Date"] });
    setTimeout(() => vi.setSystemTime(Date.now() + 60_000), 50);
    await expect(write()).rejects.toMatchObject({ code: "write_conflict" });
  });

  it("joins the running write of another client of the graph", async () => {
    const { sent, store } = await api(() => rows({ holder: "me" }));
    const second = new HydraDBCloudStore("acme", { api_key: KEY, uri: store.uri });
    await store.transaction(() => second.transaction((tx) => tx.upsertNode("default", "Entity", "x", { id: "x" })));
    expect(sent.filter(({ query }) => query.startsWith("MERGE (l:_SgLease"))).toHaveLength(1);
    await second.close();
  });

  it("isolates graphs, stops joined writes on owner exit, and gives background tasks fresh leases", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
    const { sent, store } = await api(() => rows({ holder: "me" }));
    const second = new HydraDBCloudStore("acme", { api_key: KEY, uri: store.uri });
    const other = new HydraDBCloudStore("other", { api_key: KEY, uri: store.uri });
    const events = new EventEmitter();
    let [joined, bg] = [Promise.resolve(), Promise.resolve()];
    await store.transaction(async () => {
      vi.advanceTimersByTime(60_000);
      await other.transaction(async (tx) => {
        await tx.runCypher("CREATE (:Allowed)");
        await expect(second.transaction((j) => j.runCypher("CREATE (:Expired)"))).rejects.toMatchObject({
          code: "write_conflict",
        });
      });
      const ready = once(events, "joined");
      joined = second.transaction(async (tx) => {
        events.emit("joined");
        await once(events, "released");
        await tx.runCypher("CREATE (:Late)");
      });
      bg = once(events, "released").then(async () => {
        for (const client of [store, second]) await client.transaction((tx) => tx.runCypher("CREATE (:Fresh)"));
      });
      await ready;
    });
    events.emit("released");
    await expect(joined).rejects.toMatchObject({ code: "write_conflict" });
    await bg;
    expect(sent.filter(({ query }) => !query.includes("_SgLease")).map(({ to, query }) => [to[2], query])).toEqual([
      ["other", "CREATE (:Allowed)"],
      ["acme", "CREATE (:Fresh)"],
      ["acme", "CREATE (:Fresh)"],
    ]);
    expect(sent.filter(({ query }) => query.startsWith("MERGE (l:_SgLease"))).toHaveLength(4);
    await second.close();
    await other.close();
  });

  it("fails a snapshot read that lost its lease", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
    const taken = [true];
    const { store } = await api(() => (taken.pop() ? rows({ holder: "me" }) : rows()));
    const read = store.readSnapshot(async () => {
      vi.advanceTimersByTime(60_000);
    });
    await expect(read).rejects.toMatchObject({ code: "write_conflict" });
  });

  it("keeps every column and key of a raw row", async () => {
    const { store } = await api(() => rows({ _keys: 1, m: { _lock: 2, a: 3 } }));
    expect((await store.runCypher("RETURN 1 AS _keys")).rows).toEqual([{ _keys: 1, m: { _lock: 2, a: 3 } }]);
  });

  it("hides the key when a server message echoes it", async () => {
    const { store } = await api(() => [400, { detail: { message: `key ${KEY} is not allowed` } }]);
    const exc = await store.getNode("default", "Entity", "x").catch((e) => e);
    expect(exc.message).toContain("key *** is not allowed");
    expect(inspect(exc, { depth: 9 }) + JSON.stringify(exc.toJSON?.() ?? {})).not.toContain(KEY);
  });

  it("stops a writer that lost its lease before its next batch", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
    const lease = { holder: "", expired: false };
    const written: [string, string][] = [];
    let renewed = 0;
    const answer = (query: string, params: Record<string, string>, who: string): unknown[] => {
      if (query.startsWith("MERGE (l:_SgLease")) {
        if (lease.holder && !lease.expired) return [];
        Object.assign(lease, { holder: params.holder, expired: false });
        return [{ holder: params.holder }];
      }
      if (!query.startsWith("MATCH (l:_SgLease")) {
        written.push([who, JSON.stringify(params)]);
        return [];
      }
      const mine = lease.holder === params.holder;
      if (!query.includes("RETURN l.holder")) {
        if (mine) lease.holder = "";
        return [];
      }
      if (who === "Bearer key-a") renewed += 1;
      return mine ? [{ holder: params.holder }] : [];
    };
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const { query, params } = JSON.parse(Buffer.concat(chunks).toString());
      const data = answer(query, params, req.headers.authorization ?? "");
      res.writeHead(200).end(JSON.stringify({ data }));
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const uri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const a = new HydraDBCloudStore("acme", { api_key: "key-a", uri });
    const b = new HydraDBCloudStore("acme", { api_key: "key-b", uri });
    let pause!: () => void;
    const paused = new Promise<void>((resolve) => {
      pause = resolve;
    });
    const other = paused.then(() =>
      b.transaction((tx) => tx.upsertNode("default", "Chunk", "from-b", { id: "from-b" })),
    );
    const first = a.transaction(async (tx) => {
      await tx.upsertNode("default", "Chunk", "a-1", { id: "a-1" });
      lease.expired = true;
      pause();
      await other;
      vi.advanceTimersByTime(10_000);
      await vi.waitFor(() => expect(renewed).toBe(1));
      await new Promise((settled) => setImmediate(settled));
      await expect(
        b.transaction((next) => next.upsertNode("default", "Chunk", "a-2", { id: "a-2" })),
      ).rejects.toMatchObject({ code: "write_conflict" });
      await a.transaction((next) => next.upsertNode("default", "Chunk", "a-2", { id: "a-2" }));
    });
    await expect(first).rejects.toMatchObject({ code: "write_conflict" });
    expect(written.some(([who, p]) => who === "Bearer key-b" && p.includes("from-b"))).toBe(true);
    expect(written.filter(([, p]) => p.includes("a-2"))).toEqual([]);
  });

  it("opens a ready collection with one request", async () => {
    const { sent, store } = await api(() => rows({ id: "backfilled" }));
    await store.initialize();
    expect(sent).toHaveLength(1);
  });

  it.each([
    [{ auth: ["neo4j", KEY] as [string, string] }, "auth"],
    [{ auth: `${KEY}\n` }, "auth"],
    [{ database: null }, "database"],
    [{ uri: "http://api.hydradb.com" }, "uri"],
    [{ uri: `https://${KEY}@api.hydradb.com` }, "uri"],
  ])("checks the settings %o before any request", (given, field) => {
    const valid = { ...DEFAULT_SETTINGS, store: "hydradb-cloud", auth: KEY, database: "acme" };
    checkSettings(valid);
    const check = () => checkSettings({ ...valid, ...given });
    expect(check).toThrow(expect.objectContaining({ code: "invalid_setting", field }));
    expect(check).not.toThrow(KEY);
  });
});
