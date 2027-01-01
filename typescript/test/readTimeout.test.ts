import { createServer, type Server, type Socket } from "node:net";
import neo4j from "neo4j-driver";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FalkorDBStore,
  HydraDBStore,
  type HydraDBStoreOptions,
  Neo4jStore,
  SelfGraph,
  StoreError,
  ValidationError,
} from "../src/index.js";
import { openDriver } from "../src/stores/bolt.js";
import { leaseFor } from "../src/stores/cypherPrimitives.js";

const never = (): Promise<never> => new Promise<never>(() => undefined);

vi.mock("falkordb", () => ({
  FalkorDB: {
    connect: async () => ({
      on: () => undefined,
      close: async () => undefined,
      connection: Promise.resolve({
        isReady: true,
        duplicate: () => ({
          on: () => undefined,
          connect: async () => ({
            close: async () => undefined,
            sendCommand: (args: string[]) => (args[0] === "SET" ? Promise.resolve("OK") : never()),
          }),
        }),
      }),
      selectGraph: () => ({ query: never, roQuery: never }),
    }),
  },
}));

/**
 * A neo4j driver whose server accepts every call and never answers it.
 *
 * @return (unknown): the fake driver.
 */
function stalledDriver(): unknown {
  const result = { keys: never };
  const tx = { run: () => result, commit: never, rollback: never };
  const session = { run: () => result, beginTransaction: () => tx, close: never };
  return { session: () => session, close: async () => undefined };
}

const BOLT_LOGINS = new Set([0x01, 0x0f, 0x54, 0x6a, 0x6b]);
const BOLT_SUCCESS = Buffer.from("0003b170a00000", "hex");
const BOLT_MANIFEST = Buffer.from("000001ff010000040500", "hex");

/**
 * Write bytes in packets of one byte each.
 *
 * @param conn (Socket): the connection.
 * @param bytes (Buffer): the bytes.
 */
async function trickle(conn: Socket, bytes: Buffer): Promise<void> {
  conn.setNoDelay(true);
  for (const byte of bytes) {
    conn.write(Buffer.of(byte));
    await new Promise((done) => setTimeout(done, 5));
  }
}

/**
 * Speak Bolt 5.4 on one connection: answer the handshake and each login or reset, and never answer a query.
 *
 * @param conn (Socket): the client connection.
 * @param split (boolean): offer that version in a manifest sent one byte at a time, as HydraDB can.
 */
function answerLoginsOnly(conn: Socket, split = false): void {
  let data = Buffer.alloc(0);
  let message = Buffer.alloc(0);
  let shook = false;
  conn.on("error", () => undefined);
  conn.on("data", (chunk: Buffer) => {
    data = Buffer.concat([data, chunk]);
    if (!shook) {
      if (data.length < 20) return;
      data = data.subarray(20);
      shook = true;
      if (split) return trickle(conn, BOLT_MANIFEST);
      conn.write(Buffer.from("00000405", "hex"));
    }
    if (split) data = data.subarray(5);
    split = false;
    while (data.length >= 2 && data.length >= 2 + data.readUInt16BE(0)) {
      const size = data.readUInt16BE(0);
      const body = data.subarray(2, 2 + size);
      data = data.subarray(2 + size);
      if (size) {
        message = Buffer.concat([message, body]);
        continue;
      }
      if (message.length > 1 && BOLT_LOGINS.has(message[1]!)) conn.write(BOLT_SUCCESS);
      message = Buffer.alloc(0);
    }
  });
}

/**
 * A plain Bolt server on a free port that logs clients in and never answers a query, like a node not ready.
 *
 * @param split (boolean): send the handshake reply one byte at a time.
 * @return (Promise<[Server, Set<Socket>]>): the listening server, and the connections it has taken.
 */
async function notReadyBoltServer(split = false): Promise<[Server, Set<Socket>]> {
  const conns = new Set<Socket>();
  const server = createServer((conn) => {
    conns.add(conn);
    answerLoginsOnly(conn, split);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return [server, conns];
}

it("connects on the first try when the handshake reply comes in many packets", async () => {
  const [server, conns] = await notReadyBoltServer(true);
  const driver = openDriver(`bolt://127.0.0.1:${(server.address() as { port: number }).port}`, "token", {});
  try {
    await expect(driver.verifyConnectivity()).resolves.toBeUndefined();
    expect(conns.size).toBe(1);
  } finally {
    await driver.close();
    for (const conn of conns) conn.destroy();
    server.close();
  }
});

it("leaves a driver that was already connected as it is", async () => {
  const [server, conns] = await notReadyBoltServer();
  const uri = `bolt://127.0.0.1:${(server.address() as { port: number }).port}`;
  const shared = neo4j.driver(uri, undefined, { connectionLivenessCheckTimeout: 0 });
  try {
    await shared.verifyConnectivity();
    vi.resetModules();
    const bolt = await import("../src/stores/bolt.js");
    await bolt.openDriver(uri, "token", {}).close();
    for (let i = 0; i < 3; i++) await shared.verifyConnectivity();
    expect(conns.size).toBe(1);
  } finally {
    await shared.close();
    for (const conn of conns) conn.destroy();
    server.close();
  }
});

it("gives up on a handshake reply that never ends", async () => {
  let sent = 0;
  const server = createServer((conn) => {
    conn.on("error", () => undefined);
    conn.once("data", () => {
      conn.write(Buffer.from("000001ffffffff7f", "hex"));
      const timer = setInterval(() => conn.write(Buffer.alloc(1024), () => (sent += 1024)), 1);
      conn.on("close", () => clearInterval(timer));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const driver = openDriver(`bolt://127.0.0.1:${(server.address() as { port: number }).port}`, "token", {});
  try {
    await expect(driver.verifyConnectivity()).rejects.toThrow();
    expect(sent).toBeLessThan(1_000_000);
  } finally {
    await driver.close();
    server.close();
  }
});

describe("HydraDB read timeout", () => {
  const ann = { entities: [{ name: "Ann", type: "Person" }] };

  it("fails a call to a node that accepts Bolt but never answers after the read timeout", async () => {
    const [server, conns] = await notReadyBoltServer();
    const uri = `bolt://127.0.0.1:${(server.address() as { port: number }).port}`;
    const store = new HydraDBStore(uri, { auth: "token", read_timeout: 0.25 });
    const calls: [() => Promise<unknown>, string][] = [
      [() => store.initialize(), "0.25"],
      [() => store.runCypher("RETURN 1"), "0.25"],
      [() => store.runCypher("RETURN 1", null, { timeout: 1 }), "1.25"],
      [() => store.getNode("ns", "Entity", "x"), "0.25"],
      [() => store.transaction(async () => expect.fail("the write must not run without a lease")), "0.25"],
      [() => new SelfGraph(store).insert.facts(ann), "0.25"],
    ];
    try {
      for (const [call, seconds] of calls) {
        const started = performance.now();
        const exc = await call().catch((e: unknown) => e);
        expect(performance.now() - started).toBeLessThan((Number(seconds) + 3) * 1000);
        expect(exc).toBeInstanceOf(StoreError);
        expect([(exc as StoreError).code, (exc as StoreError).retryable, (exc as StoreError).message]).toEqual([
          "store_unreachable",
          false,
          `the server at ${uri} sent no reply within ${seconds} seconds; check that it is running and not stalled, ` +
            "or raise read_timeout for slow queries",
        ]);
      }
      await store.close();
    } finally {
      for (const conn of conns) conn.destroy();
      server.close();
    }
  }, 15_000);

  it("checks the HydraDB read timeout", () => {
    for (const bad of [0, -1, "30", true, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new HydraDBStore("bolt://127.0.0.1:1", { read_timeout: bad as number })).toThrow(ValidationError);
    }
    const stored = (options: HydraDBStoreOptions) =>
      (new HydraDBStore("bolt://127.0.0.1:1", options) as unknown as { readTimeout: number | null }).readTimeout;
    expect([stored({}), stored({ read_timeout: 5 }), stored({ read_timeout: null })]).toEqual([30, 5, null]);
  });

  for (const renews of [true, false]) {
    it(`fails a write that gets no reply once, with no retry, when the lease ${renews ? "still renews" : "stalls too"}`, async () => {
      const store = new HydraDBStore("bolt://127.0.0.1:1", { read_timeout: 0.5 });
      const sent: string[] = [];
      let lease: { fence: number; holder: string } | null = null;
      const internal = store as unknown as {
        driver: { close: () => Promise<void> };
        queue(): unknown;
      };
      await internal.driver.close();
      const answer = (rows: { fence: number; holder: string }[]) => {
        const keys = ["fence", "holder"];
        const records = rows.map((row) => ({ keys, get: (key: "fence" | "holder") => row[key] }));
        const summary = { counters: { updates: () => ({}) } };
        return Object.assign(Promise.resolve({ records, summary }), { keys: async () => keys });
      };
      const session = {
        close: async () => undefined,
        run: (query: string, params: { rows: { fence: number; holder: string }[] }) => {
          const leasing = query.includes("_SgWriteLock");
          if (!leasing) sent.push(query);
          if (!leasing || (sent.length && !renews)) return { keys: never };
          if (!query.includes("MERGE")) return answer(lease ? [lease] : []);
          lease = { fence: Number(params.rows[0]!.fence), holder: params.rows[0]!.holder };
          return answer([]);
        },
      };
      Object.assign(store, { leaseMs: 200, driver: { session: () => session, close: async () => undefined } });
      const started = performance.now();
      const exc = await store
        .transaction(async (tx) => {
          await tx.upsertNode("ns", "Source", "x:queued", { id: "x:queued", ns: "ns" });
          await tx.nodeExists("ns", "Source", "x:other");
        })
        .catch((e: unknown) => e);
      expect(performance.now() - started).toBeLessThan(3000);
      expect([(exc as StoreError).code, (exc as StoreError).retryable, sent.length]).toEqual([
        "store_unreachable",
        false,
        1,
      ]);
      expect((lease as unknown as { holder: string }).holder === "").toBe(renews);
      expect(internal.queue()).toBeUndefined();
      expect(leaseFor(store.writeScope())).toBeUndefined();
      await store.close();
    }, 10_000);
  }

  it("reports the read timeout of a write in which another statement lost its connection, so it is not retried", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { read_timeout: 0.3 });
    await (store as unknown as { driver: { close: () => Promise<void> } }).driver.close();
    let lease = { fence: 0, holder: "" };
    let sent = 0;
    const session = {
      close: async () => undefined,
      run: (query: string, params: { rows: { fence: number; holder: string }[] }) => {
        if (!query.includes("_SgWriteLock")) {
          if (sent++) return { keys: never };
          throw Object.assign(new Error("read ECONNRESET"), { code: "SessionExpired" });
        }
        if (query.includes("MERGE")) lease = { fence: Number(params.rows[0]!.fence), holder: params.rows[0]!.holder };
        const row = lease;
        const keys = ["fence", "holder"];
        const records = [{ keys, get: (key: "fence" | "holder") => row[key] }];
        const summary = { counters: { updates: () => ({}) } };
        return Object.assign(Promise.resolve({ records, summary }), { keys: async () => keys });
      },
    };
    const driver = { session: () => session, close: async () => undefined, getServerInfo: async () => ({}) };
    Object.assign(store, { driver });
    const exc = await store
      .transaction(async (tx) => {
        for (const id of ["a", "b"]) await tx.upsertNode("ns", "Source", id, { id, ns: "ns" });
      })
      .catch((e: unknown) => e);
    expect([(exc as StoreError).code, (exc as StoreError).retryable, sent]).toEqual(["store_unreachable", false, 2]);
    expect((exc as StoreError).message).toContain("sent no reply within");
    await store.close();
  }, 10_000);

  it("leaves a later write's lease alone when the renewal of an earlier write settles after its release gave up", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { read_timeout: 5 });
    await (store as unknown as { driver: { close: () => Promise<void> } }).driver.close();
    let lease = { fence: 0, holder: "" };
    let stall = false;
    let settle: (() => void) | null = null;
    const session = {
      close: async () => undefined,
      run: (query: string, params: { rows: { fence: number; holder: string }[] }) => {
        const keys = ["fence", "holder"];
        if (query.includes("MERGE")) {
          const { fence, holder } = params.rows[0]!;
          if (fence > lease.fence) lease = { fence, holder };
        }
        const row = lease;
        const records = [{ keys, get: (key: "fence" | "holder") => row[key] }];
        const wait = stall && !settle ? new Promise<void>((resolve) => (settle = resolve)) : Promise.resolve();
        const sent = wait.then(() => ({ records, summary: { counters: { updates: () => ({}) } } }));
        return Object.assign(sent, { keys: () => sent.then(() => keys) });
      },
    };
    Object.assign(store, { leaseMs: 300, driver: { session: () => session, close: async () => undefined } });
    await store.holdWriters(async () => {
      stall = true;
      await vi.waitFor(() => expect(settle).not.toBeNull());
    });
    const first = lease.holder;
    await store.holdWriters(async () => {
      const second = lease.holder;
      expect(["", first]).not.toContain(second);
      settle!();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(lease.holder).toBe(second);
    });
    expect(lease.holder).toBe("");
  }, 10_000);
});

describe("read timeouts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fails a call to a stalled Bolt or FalkorDB server after the read timeout", async () => {
    vi.spyOn(neo4j, "driver").mockReturnValue(stalledDriver() as ReturnType<typeof neo4j.driver>);
    const stores = [
      [new Neo4jStore("bolt://127.0.0.1:1", { read_timeout: 0.25 }), "bolt://127.0.0.1:1"],
      [new FalkorDBStore("127.0.0.1", 1, { read_timeout: 0.25 }), "127.0.0.1:1"],
    ] as const;
    for (const [store, server] of stores) {
      for (const [limits, seconds] of [
        [{}, "0.25"],
        [{ timeout: 1 }, "1.25"],
      ] as const) {
        const exc = await store.runCypher("RETURN 1", null, limits).catch((e: unknown) => e);
        expect(exc).toBeInstanceOf(StoreError);
        expect((exc as StoreError).code).toBe("store_unreachable");
        expect((exc as StoreError).message).toMatch(
          new RegExp(`^the server at ${server.replaceAll(".", "\\.")} sent no reply within ${seconds} seconds`),
        );
      }
    }
    const exc = await new SelfGraph(stores[0][0]).insert
      .facts({ entities: [{ name: "Ann", type: "Person" }] })
      .catch((e: unknown) => e);
    expect((exc as StoreError).code).toBe("store_unreachable");
    const write = await stores[1][0].transaction((tx) => tx.runCypher("CREATE (:X)")).catch((e: unknown) => e);
    expect((write as StoreError).code).toBe("store_unreachable");
    for (const bad of [0, -1, "30", true]) {
      expect(() => new FalkorDBStore("127.0.0.1", 1, { read_timeout: bad as number })).toThrow(ValidationError);
    }
  });
});
