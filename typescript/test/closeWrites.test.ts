import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { type GraphPrimitives, type LLMClient, SelfGraph, SQLiteStore, ValidationError } from "../src/index.js";
import { tempDir } from "./helpers.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");

afterEach(() => {
  vi.useRealTimers();
});

/**
 * Build a graph whose every write waits inside its open transaction until the returned gate opens.
 *
 * @return ({ g: SelfGraph; entered: Promise<void>; open: () => void }): the graph, a promise kept once a write is inside, and the gate.
 */
async function gated(): Promise<{
  g: SelfGraph;
  store: SQLiteStore;
  entered: Promise<void>;
  open: () => void;
}> {
  const store = new SQLiteStore(":memory:");
  const g = new SelfGraph(store);
  await g.initialize();
  let inside!: () => void;
  let open!: () => void;
  const entered = new Promise<void>((resolve) => {
    inside = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const transaction = store.transaction.bind(store);
  store.transaction = <T>(fn: (tx: GraphPrimitives) => Promise<T>) =>
    transaction(async (tx) => {
      inside();
      await gate;
      return fn(tx);
    });
  return { g, store, entered, open };
}

it.skipIf(sqlite === undefined)("close waits for a running write", async () => {
  const { g, entered, open } = await gated();
  const write = g.entities.create("Ann", "Person");
  await entered;
  let closed = false;
  const closing = g.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(closed).toBe(false);
  open();
  await closing;
  expect((await write).name).toBe("Ann");
});

it.skipIf(sqlite === undefined)("a second close waits for the same shutdown", async () => {
  const { g, store, entered, open } = await gated();
  const closeStore = vi.spyOn(store, "close");
  const write = g.entities.create("Ann", "Person");
  await entered;
  let firstDone = false;
  let secondDone = false;
  const first = g.close().then(() => {
    firstDone = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = g.close().then(() => {
    secondDone = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(firstDone).toBe(false);
  expect(secondDone).toBe(false);
  await expect(g.entities.create("Bo", "Person")).rejects.toMatchObject({
    code: "graph_closed",
    message: "this SelfGraph is closed; create a new SelfGraph to keep using the store",
  });
  open();
  await first;
  await second;
  await g.close();
  expect((await write).name).toBe("Ann");
  expect(closeStore).toHaveBeenCalledTimes(1);
});

it.skipIf(sqlite === undefined)("close past the wait fails the write as graph_closed", async () => {
  const { g, entered, open } = await gated();
  const write = g.entities.create("Ann", "Person");
  const outcome = write.catch((exc: unknown) => exc);
  await entered;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const closing = g.close();
  await vi.advanceTimersByTimeAsync(30_000);
  await closing;
  open();
  expect(await outcome).toMatchObject({
    code: "graph_closed",
    message:
      "this SelfGraph was closed while a write was running and the write did not finish; " +
      "run it again on a new SelfGraph",
  });
});

/**
 * A gate that holds callers until it opens.
 *
 * @return ({ hold: () => Promise<void>; entered: Promise<void>; open: () => void }): waits at the gate, a promise kept once something waits, and the gate.
 */
function gate(): { hold: () => Promise<void>; entered: Promise<void>; open: () => void } {
  let inside!: () => void;
  let open!: () => void;
  const entered = new Promise<void>((resolve) => {
    inside = resolve;
  });
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    hold: () => {
      inside();
      return opened;
    },
    entered,
    open,
  };
}

/**
 * Close g while write is held, check close waits, then open the gate.
 *
 * @param g (SelfGraph): the graph to close.
 * @param write (Promise<T>): the running write.
 * @param held (ReturnType<typeof gate>): the gate holding the write.
 * @return (T): the write's result.
 */
async function closeWhileHeld<T>(g: SelfGraph, write: Promise<T>, held: ReturnType<typeof gate>): Promise<T> {
  const outcome = write.catch((exc: unknown) => exc);
  await held.entered;
  let closed = false;
  const closing = g.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(closed).toBe(false);
  held.open();
  await closing;
  return (await outcome) as T;
}

it.skipIf(sqlite === undefined)("close waits for first-use initialize", async () => {
  const store = new SQLiteStore(":memory:");
  const g = new SelfGraph(store);
  const held = gate();
  const initialize = store.initialize.bind(store);
  store.initialize = async () => {
    await held.hold();
    await initialize();
  };
  expect(await closeWhileHeld(g, g.entities.create("Ann", "Person"), held)).toMatchObject({
    code: "graph_closed",
    message: "this SelfGraph is closed; create a new SelfGraph to keep using the store",
  });
});

it.skipIf(sqlite === undefined)("close waits for a text insert still extracting", async () => {
  const path = join(tempDir("close-extract-"), "g.sqlite");
  const held = gate();
  const llm: LLMClient = {
    async generate({ output }) {
      await held.hold();
      const fields = (output as unknown as { shape: Record<string, unknown> }).shape;
      const reply =
        "entities" in fields
          ? { entities: [{ type: "Person", name: "Ann", aliases: [] }] }
          : "relations" in fields
            ? { relations: [] }
            : "preferences" in fields
              ? { preferences: [] }
              : { decisions: [] };
      return reply as never;
    },
  };
  const g = new SelfGraph(new SQLiteStore(path), { llm, extraction: "llm" });
  await g.initialize();
  const result = await closeWhileHeld(g, g.insert.text("Ann is here."), held);
  expect(result.entities.map((e) => e.name)).toEqual(["Ann"]);
  const again = new SelfGraph(new SQLiteStore(path));
  expect((await again.entities.list()).items.map((e) => e.name)).toEqual(["Ann"]);
  await again.close();
});

it.skipIf(sqlite === undefined)("close waits for a whole listing, its first-use setup included", async () => {
  const store = new SQLiteStore(":memory:");
  const seed = new SelfGraph(store);
  await seed.entities.create("Ann", "Person");
  const g = new SelfGraph(store);
  const held = gate();
  const initialize = store.initialize.bind(store);
  store.initialize = async () => {
    await held.hold();
    return initialize();
  };
  const page = await closeWhileHeld(g, g.entities.list(), held);
  expect(page).toMatchObject({ items: [{ name: "Ann" }] });
  await seed.close();
});

it.skipIf(sqlite === undefined).each(["entities", "relations"] as const)(
  "close waits for a whole count of %s, its first-use setup included",
  async (kind) => {
    const store = new SQLiteStore(":memory:");
    const seed = new SelfGraph(store);
    const [ann, bob] = [await seed.entities.create("Ann", "Person"), await seed.entities.create("Bob", "Person")];
    await seed.relations.create(ann.id, "KNOWS", bob.id);
    const g = new SelfGraph(store);
    const held = gate();
    const initialize = store.initialize.bind(store);
    store.initialize = async () => {
      await held.hold();
      return initialize();
    };
    expect(await closeWhileHeld(g, g[kind].count(), held)).toBe(kind === "entities" ? 2 : 1);
    await seed.close();
  },
);

it.skipIf(sqlite === undefined)("a closed graph still reports a bad argument first", async () => {
  const g = new SelfGraph(new SQLiteStore(":memory:"));
  await g.close();
  const calls: Array<[() => Promise<unknown>, () => Promise<unknown>]> = [
    [() => g.retrieve("Ann", { as_of: "nope" }), () => g.retrieve("Ann")],
    [() => g.relations.list({ as_of: "nope" }), () => g.relations.list()],
    [() => g.maintenance.prune({ min_relevance: "x" as never }), () => g.maintenance.prune({ orphaned: true })],
  ];
  for (const [bad, good] of calls) {
    await expect(bad()).rejects.toThrow(ValidationError);
    await expect(good()).rejects.toMatchObject({
      code: "graph_closed",
      message: "this SelfGraph is closed; create a new SelfGraph to keep using the store",
    });
  }
});

it.skipIf(sqlite === undefined)("close past the wait fails the read as graph_closed", async () => {
  const store = new SQLiteStore(":memory:");
  const g = new SelfGraph(store);
  await g.entities.create("Ann", "Person");
  const held = gate();
  const getNode = store.getNode.bind(store);
  store.getNode = async (...args) => {
    await held.hold();
    return getNode(...args);
  };
  const outcome = g.entities.get("person:ann").catch((exc: unknown) => exc);
  await held.entered;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const closing = g.close();
  await vi.advanceTimersByTimeAsync(30_000);
  await closing;
  held.open();
  expect(await outcome).toMatchObject({
    code: "graph_closed",
    message:
      "this SelfGraph was closed while a read was running and the read did not finish; " +
      "run it again on a new SelfGraph",
  });
});

it.skipIf(sqlite === undefined)("a shared store stays open until its last graph closes", async () => {
  const store = new SQLiteStore(":memory:");
  const closeStore = vi.spyOn(store, "close");
  const work = new SelfGraph(store, { namespace: "work" });
  const home = new SelfGraph(store, { namespace: "home" });
  await work.entities.create("Ann", "Person");
  await home.entities.create("Bo", "Person");
  await home.close();
  await home.close();
  expect(closeStore).not.toHaveBeenCalled();
  await work.entities.create("Cy", "Person");
  expect((await work.entities.list()).items.map((e) => e.name).sort()).toEqual(["Ann", "Cy"]);
  await work.close();
  expect(closeStore).toHaveBeenCalledTimes(1);
});

it.skipIf(sqlite === undefined)("close from inside store.close returns without waiting", async () => {
  const store = new SQLiteStore(":memory:");
  const g = new SelfGraph(store);
  await g.initialize();
  const closeStore = store.close.bind(store);
  let calls = 0;
  store.close = async () => {
    calls += 1;
    await g.close();
    await closeStore();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("close hung")), 1000);
  });
  await Promise.race([g.close(), timeout]).finally(() => clearTimeout(timer));
  expect(calls).toBe(1);
});

it.skipIf(sqlite === undefined)("close from a running write returns without waiting", async () => {
  const store = new SQLiteStore(":memory:");
  const g = new SelfGraph(store);
  await g.initialize();
  const held = gate();
  const transaction = store.transaction.bind(store);
  store.transaction = <T>(fn: (tx: GraphPrimitives) => Promise<T>) =>
    transaction(async (tx) => {
      await held.hold();
      await g.close();
      return fn(tx);
    });
  const write = g.entities.create("Ann", "Person");
  await held.entered;
  let closed = false;
  const closing = g.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(closed).toBe(false);
  held.open();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("close hung")), 1000);
  });
  const [entity] = await Promise.race([Promise.all([write, closing]), timeout]).finally(() => clearTimeout(timer));
  expect(entity.name).toBe("Ann");
});

it.skipIf(sqlite === undefined)("close from a task started in a finished write still waits", async () => {
  const store = new SQLiteStore(":memory:");
  const g = new SelfGraph(store);
  await g.initialize();
  const afterFirst = gate();
  let child!: Promise<void>;
  let childDone = false;
  const transaction = store.transaction.bind(store);
  let firstTx = true;
  store.transaction = <T>(fn: (tx: GraphPrimitives) => Promise<T>) =>
    transaction(async (tx) => {
      if (firstTx) {
        firstTx = false;
        child = (async () => {
          await afterFirst.hold();
          await g.close();
          childDone = true;
        })();
      }
      return fn(tx);
    });
  await g.entities.create("First", "Person");
  const held = gate();
  store.transaction = <T>(fn: (tx: GraphPrimitives) => Promise<T>) =>
    transaction(async (tx) => {
      await held.hold();
      return fn(tx);
    });
  const write = g.entities.create("Second", "Person");
  await held.entered;
  let closingDone = false;
  const closing = g.close().then(() => {
    closingDone = true;
  });
  await afterFirst.entered;
  afterFirst.open();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(closingDone).toBe(false);
  expect(childDone).toBe(false);
  held.open();
  await closing;
  await child;
  expect((await write).name).toBe("Second");
});

it.skipIf(sqlite === undefined)("overlapping close receives shutdown failure", async () => {
  const store = new SQLiteStore(":memory:");
  const g = new SelfGraph(store);
  await g.initialize();
  const held = gate();
  store.close = async () => {
    await held.hold();
    throw new Error("close boom");
  };
  const first = g.close();
  const firstOutcome = first.catch((exc: unknown) => exc);
  await held.entered;
  const second = g.close();
  const secondOutcome = second.catch((exc: unknown) => exc);
  await new Promise((resolve) => setTimeout(resolve, 50));
  held.open();
  expect(await firstOutcome).toMatchObject({ message: "close boom" });
  expect(await secondOutcome).toMatchObject({ message: "close boom" });
  await g.close();
});
