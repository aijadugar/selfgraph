import { afterEach, expect, it, vi } from "vitest";
import { FalkorDBStore, HydraDBCloudStore } from "../src/index.js";
import { Lazy } from "../src/internal/lazy.js";

interface Gate {
  promise: Promise<void>;
  open: () => void;
}

function deferred(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function result(rows: Record<string, unknown>[] = []) {
  return { columns: rows.length ? Object.keys(rows[0]!) : [], rows, counters: {}, warnings: [] };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function cloudStore(seen: string[], started: Gate, gate: Gate): HydraDBCloudStore {
  const store = new HydraDBCloudStore("acme", { api_key: "key", uri: "http://127.0.0.1:1" });
  Object.assign(store, {
    send: async (body: Buffer) => {
      const request = JSON.parse(body.toString()) as { query: string; params: { holder: string } };
      if (request.query.startsWith("MERGE (l:_SgLease")) {
        seen.push("take");
        return result([{ holder: request.params.holder }]);
      }
      if (request.query.includes("RETURN l.holder")) {
        seen.push("renew_start");
        started.open();
        await gate.promise;
        seen.push("renew_end");
        return result([{ holder: request.params.holder }]);
      }
      seen.push("free");
      return result();
    },
  });
  return store;
}

function falkorStore(seen: string[], started: Gate, gate: Gate): FalkorDBStore {
  const sendCommand = async (args: string[]) => {
    const [command, script = ""] = args;
    if (command === "SET") {
      seen.push("take");
      return "OK";
    }
    if (script.includes("del")) {
      seen.push("free");
      return 1;
    }
    seen.push("renew_start");
    started.open();
    await gate.promise;
    seen.push("renew_end");
    return 1;
  };
  return Object.assign(new FalkorDBStore(), {
    lease: new Lazy(async () => ({ sendCommand })),
  });
}

afterEach(() => {
  vi.useRealTimers();
});

it("drains a HydraDB Cloud renewal before releasing its write lease", async () => {
  const seen: string[] = [];
  const started = deferred();
  const gate = deferred();
  const store = cloudStore(seen, started, gate);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const write = store.holdWriters(async () => {
      vi.advanceTimersByTime(10_000);
      await started.promise;
    });
    await started.promise;
    await flush();
    gate.open();
    await write;
    expect(seen).toEqual(["take", "renew_start", "renew_end", "free"]);
  } finally {
    gate.open();
    vi.useRealTimers();
  }
});

it("drains a FalkorDB renewal before releasing its write lease", async () => {
  const seen: string[] = [];
  const started = deferred();
  const gate = deferred();
  const store = falkorStore(seen, started, gate);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const write = store.holdWriters(async () => {
      vi.advanceTimersByTime(3_334);
      await started.promise;
    });
    await started.promise;
    await flush();
    gate.open();
    await write;
    expect(seen).toEqual(["take", "renew_start", "renew_end", "free"]);
  } finally {
    gate.open();
    vi.useRealTimers();
  }
});

it("releases a HydraDB Cloud lease after one lease term when its renewal stalls", async () => {
  const seen: string[] = [];
  const started = deferred();
  const gate = deferred();
  const store = cloudStore(seen, started, gate);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  try {
    let finished = false;
    const write = store
      .holdWriters(async () => {
        vi.advanceTimersByTime(10_000);
        await started.promise;
      })
      .then(() => {
        finished = true;
      });
    await started.promise;
    await flush();
    const finishedBeforeDrain = finished;
    await vi.advanceTimersByTimeAsync(30_000);
    await write;
    const seenBeforeRenewal = [...seen];
    gate.open();
    await flush();
    expect(finishedBeforeDrain).toBe(false);
    expect(seenBeforeRenewal).toEqual(["take", "renew_start", "free"]);
  } finally {
    gate.open();
    vi.useRealTimers();
  }
});

it("releases a FalkorDB lease after one lease term when its renewal stalls", async () => {
  const seen: string[] = [];
  const started = deferred();
  const gate = deferred();
  const store = falkorStore(seen, started, gate);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  try {
    let finished = false;
    const write = store
      .holdWriters(async () => {
        vi.advanceTimersByTime(3_334);
        await started.promise;
      })
      .then(() => {
        finished = true;
      });
    await started.promise;
    await flush();
    const finishedBeforeDrain = finished;
    await vi.advanceTimersByTimeAsync(10_000);
    await write;
    const seenBeforeRenewal = [...seen];
    gate.open();
    await flush();
    expect(finishedBeforeDrain).toBe(false);
    expect(seenBeforeRenewal).toEqual(["take", "renew_start", "free"]);
  } finally {
    gate.open();
    vi.useRealTimers();
  }
});
