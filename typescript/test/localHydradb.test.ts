import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildGraph } from "../src/client.js";
import { doctorReport } from "../src/doctor.js";
import { StoreError, type ValidationError } from "../src/index.js";
import { pyRepr } from "../src/internal/py.js";
import {
  buildStore,
  checkSettings,
  DEFAULT_SETTINGS,
  defaultStorePath,
  resolvedKind,
  storeKind,
} from "../src/runtime.js";
import { HydraDBStore } from "../src/stores/hydradb.js";
import {
  canStartNode,
  DOCKER_LIMITS,
  ensureNode,
  freePort,
  LOCK_LIMITS,
  LocalHydraDBStore,
  nodeCert,
  nodePort,
  nodeToken,
  nodeVolume,
  startLine,
  writeNode,
} from "../src/stores/localHydradb.js";
import { SQLiteStore } from "../src/stores/sqlite.js";
import { tempDir } from "./helpers.js";

const FAKE_NODE = `#!${process.execPath}
const { writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const [host, port] = process.env.GRAPH_BOLT_ADDR.split(":");
const seen = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => ["GRAPH_", "LOCAL_", "CLOUD_", "RUST_MIN"].some((p) => k.startsWith(p))),
);
writeFileSync(join(dirname(process.env.LOCAL_PATH), "env.json"), JSON.stringify(seen));
const { readFileSync } = require("node:fs");
const tls = { key: readFileSync(process.env.GRAPH_TLS_PRIVATE_KEY), cert: readFileSync(process.env.GRAPH_TLS_CERTIFICATE) };
const server = require("node:tls").createServer(tls, (socket) => {
  socket.once("data", () => socket.end(Buffer.alloc(4), () => server.close()));
});
server.listen(Number(port), host);
setTimeout(() => process.exit(0), 30000).unref();
`;

const sqlite = process.getBuiltinModule?.("node:sqlite");
const openssl =
  (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => join(dir, process.platform === "win32" ? "openssl.exe" : "openssl"))
    .find((path) => existsSync(path)) ?? null;
let bin = "";
let app = "";

/**
 * Make the project's node certificate with openssl, as the node's container does.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (string): the folder.
 */
function projectCert(folder: string): string {
  nodeToken(folder);
  mkdirSync(join(folder, "tls"), { recursive: true });
  const subject = ["-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"];
  const files = ["-keyout", join(folder, "tls", "node.key"), "-out", nodeCert(folder)];
  spawnSync(openssl!, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", ...subject, ...files]);
  return folder;
}

/**
 * A server on a free port that answers every Bolt handshake, over TLS with the project's key when folder is set,
 * else in plain Bolt with a version and a SUCCESS.
 *
 * @param folder (string | null): the project's HydraDB folder whose certificate and key it presents, or null.
 * @param port (number): the port to listen on, or 0 for a free one.
 * @return (Promise<{ server: Server; port: number; seen: Buffer[] }>): the server, its port, and the first bytes
 *   each client sent.
 */
async function boltServer(
  folder: string | null = null,
  port = 0,
): Promise<{ server: Server; port: number; seen: Buffer[] }> {
  const seen: Buffer[] = [];
  const answer = (reply: Buffer) => (socket: import("node:net").Socket) =>
    socket.once("data", (chunk: Buffer) => {
      seen.push(chunk);
      socket.write(reply);
    });
  const server =
    folder === null
      ? createServer(answer(Buffer.from("000004050003b170a00000", "hex")))
      : createTlsServer(
          { key: readFileSync(join(folder, "tls", "node.key")), cert: readFileSync(nodeCert(folder)) },
          answer(Buffer.alloc(4)),
        );
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  return { server, port: (server.address() as { port: number }).port, seen };
}

beforeEach(() => {
  const home = tempDir("selfgraph-local-");
  app = join(home, "app");
  bin = join(home, "bin");
  mkdirSync(join(app, ".git"), { recursive: true });
  mkdirSync(bin);
  for (const key of ["HOME", "USERPROFILE"]) vi.stubEnv(key, home);
  vi.stubEnv("PATH", bin);
  vi.stubEnv("SELFGRAPH_STORE", undefined);
  vi.stubEnv("SELFGRAPH_URI", undefined);
  vi.spyOn(process, "cwd").mockReturnValue(app);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/**
 * The Docker command a store_not_started message names for a project's node.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's port.
 * @return (string): the command.
 */
function startCommand(folder: string, port: number): string {
  const user = process.getuid && process.getgid ? `--user ${process.getuid()}:${process.getgid()} ` : "";
  return (
    `docker run -d --rm --name selfgraph-hydradb-${port} ${user}-p 127.0.0.1:${port}:7687 ` +
    `--mount type=bind,src=${folder},dst=/data ` +
    "-e CLOUD_PROVIDER=local -e GRAPH_NODE_LOG=warn -e RUST_MIN_STACK=33554432 " +
    "-e GRAPH_GRACEFUL_SHUTDOWN_MS=5000 -e GRAPH_WAL_FLUSH_INTERVAL_MS=1 -e LOCAL_PATH=/data/store -e GRAPH_DATA_CACHE_DIR=/data/cache -e GRAPH_AUTH_TOKEN_FILE=/data/auth-token " +
    "-e GRAPH_TLS_CERTIFICATE=/data/tls/node.crt -e GRAPH_TLS_PRIVATE_KEY=/data/tls/node.key " +
    "--entrypoint sh ghcr.io/hydra-db/hydradb:0.6.0 -c '[ -s /data/tls/node.crt ] || { t=$(mktemp -d " +
    "/data/tls.XXXXXX) && openssl req -x509 -newkey rsa:2048 -nodes -days 36500 -subj /CN=127.0.0.1 -addext " +
    "subjectAltName=IP:127.0.0.1 -keyout $t/node.key -out $t/node.crt 2>/dev/null && mv -T $t /data/tls || " +
    "rm -rf $t; }; exec graph-node'"
  );
}

it.skipIf(process.platform === "win32" || !openssl)(
  "keeps the TLS key private when openssl writes it world-readable",
  async () => {
    writeFileSync(
      join(bin, "openssl"),
      `#!/bin/sh\n"${openssl}" "$@" || exit $?\nwhile [ $# -gt 0 ]; do [ "$1" = -keyout ] && /bin/chmod 644 "$2"; shift; done\n`,
    );
    chmodSync(join(bin, "openssl"), 0o755);
    writeFileSync(join(bin, "graph-node"), FAKE_NODE);
    chmodSync(join(bin, "graph-node"), 0o755);
    const folder = defaultStorePath("hydradb");
    nodeToken(folder);
    await ensureNode(folder, nodePort(folder), true);
    expect(statSync(join(folder, "tls", "node.key")).mode & 0o777).toBe(0o600);
  },
);

it("opens this project's local HydraDB node when no store is set", async () => {
  const folder = defaultStorePath("hydradb");
  expect([storeKind(DEFAULT_SETTINGS), folder.endsWith(".hydradb")]).toEqual(["hydradb", true]);
  const store = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb" })) as LocalHydraDBStore;
  expect([store instanceof LocalHydraDBStore, store.folder, store.start]).toEqual([true, folder, true]);
  const off = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "0" }));
  expect((off as LocalHydraDBStore).start).toBe(false);
  expect(store.port).toBe(nodePort(folder));
  expect(store.port >= 21000 && store.port < 30000).toBe(true);
  const ports = ["app", "ünï"].map((name) => nodePort(`/home/u/.selfgraph/projects/${name}-0123456789ab.hydradb`));
  expect(ports).toEqual([28303, 24291]);
  const written = readFileSync(join(folder, "auth-token"), "utf8");
  expect([/^[0-9a-f]{64}\n$/.test(written), nodeToken(folder)]).toEqual([true, written.trim()]);
  if (process.platform !== "win32") expect(statSync(join(folder, "auth-token")).mode & 0o777).toBe(0o600);
  expect(readdirSync(folder).sort()).toEqual(["auth-token", "cache", "store"]);
  await store.close();
});

it.skipIf(openssl === null)("doctor creates nothing in the folder of a running node", async () => {
  const folder = projectCert(defaultStorePath("hydradb"));
  for (const name of ["store", "cache"]) rmdirSync(join(folder, name));
  const before = readdirSync(folder).sort();
  const { server, seen } = await boltServer(folder, nodePort(folder));
  try {
    const report = await doctorReport({ ...DEFAULT_SETTINGS, store: "hydradb" });
    expect(report.checks.find((row) => row.name === "store")?.status).toBe("fail");
  } finally {
    server.close();
  }
  expect(seen.length).toBeGreaterThan(1);
  expect(readdirSync(folder).sort()).toEqual(before);
});

it("stops the node cleanly before Docker's stop timeout even with a client connected", () => {
  expect(startLine("/p.hydradb", 21000)).toContain(" -e GRAPH_GRACEFUL_SHUTDOWN_MS=5000 ");
});

it("quotes the start command for PowerShell on Windows", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    const line = startLine("C:\\Users\\O'Neil b\\p.hydradb", 21000);
    expect(line).toContain(String.raw`--mount 'type=bind,src=C:\Users\O''Neil b\p.hydradb,dst=/data' `);
    expect(line).toContain(" -c '[ -s /data/tls/node.crt ] || { t=$(mktemp -d ");
    expect(line).not.toContain('"');
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

it.skipIf(process.platform === "win32")("derives the node port from the folder's real path", () => {
  const root = tempDir("selfgraph-port-");
  mkdirSync(join(root, "real"));
  symlinkSync(join(root, "real"), join(root, "link"));
  const folder = (base: string) => join(root, base, ".selfgraph", "projects", "app-0123456789ab.hydradb");
  expect(nodePort(folder("link"))).toBe(nodePort(folder("real")));
});

it("reports a missing local node in readiness with the command that starts it", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  const graph = buildGraph({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "0" });
  const report = await graph.readiness();
  expect([report.ready, report.reachable, report.store]).toEqual([false, false, "LocalHydraDBStore"]);
  expect(report.error).toBe(
    `no HydraDB node is running for this project at bolt://127.0.0.1:${port} and start_local is off; start it ` +
      `with: ${startCommand(folder, port)}, or turn on the start_local option (or SELFGRAPH_START_LOCAL) to let ` +
      "SelfGraph start it with graph-node or docker",
  );
  const raised = await graph.initialize().catch((exc: unknown) => exc);
  expect(raised).toBeInstanceOf(StoreError);
  expect([(raised as StoreError).code, (raised as StoreError).field]).toEqual(["store_not_started", "store"]);
  await graph.close();
  const starting = buildGraph({ ...DEFAULT_SETTINGS, store: "hydradb" });
  expect((await starting.readiness()).error).toBe(
    `no HydraDB node is running for this project at bolt://127.0.0.1:${port}, and neither graph-node nor docker ` +
      "is on PATH to start one (the PATH this process started with, which an agent may set shorter than your " +
      "shell's); if one is installed, add its folder to that PATH, else install Docker " +
      '(https://docs.docker.com/get-docker/) and retry, or use a SQLite file instead: pass store: "sqlite" (or ' +
      "SELFGRAPH_STORE=sqlite)",
  );
  await starting.close();
});

it.skipIf(sqlite === undefined)(
  "leaves the project unmarked when its node does not open, so its SQLite file still opens",
  async () => {
    const graph = buildGraph(DEFAULT_SETTINGS);
    expect((await graph.readiness()).reachable).toBe(false);
    const raised = await graph.initialize().catch((exc: unknown) => exc);
    await graph.close();
    expect((raised as StoreError).code).toBe("store_not_started");
    expect(existsSync(join(defaultStorePath("hydradb"), "migrated"))).toBe(false);
    const sqlite = new SQLiteStore(defaultStorePath("sqlite"));
    await sqlite.initialize();
    await sqlite.close();
    expect(resolvedKind(DEFAULT_SETTINGS)).toBe("sqlite");
  },
);

it.skipIf(process.platform === "win32" || !openssl)(
  "starts a missing local node with graph-node from PATH only when asked",
  async () => {
    symlinkSync(openssl!, join(bin, "openssl"));
    writeFileSync(join(bin, "graph-node"), FAKE_NODE);
    chmodSync(join(bin, "graph-node"), 0o755);
    const folder = defaultStorePath("hydradb");
    const port = nodePort(folder);
    nodeToken(folder);
    await expect(ensureNode(folder, port)).rejects.toThrow(StoreError);
    expect(existsSync(join(folder, "env.json"))).toBe(false);
    await ensureNode(folder, port, true);
    expect(JSON.parse(readFileSync(join(folder, "env.json"), "utf8"))).toEqual({
      CLOUD_PROVIDER: "local",
      GRAPH_NODE_LOG: "warn",
      RUST_MIN_STACK: "33554432",
      GRAPH_GRACEFUL_SHUTDOWN_MS: "5000",
      GRAPH_WAL_FLUSH_INTERVAL_MS: "1",
      LOCAL_PATH: join(folder, "store"),
      GRAPH_DATA_CACHE_DIR: join(folder, "cache"),
      GRAPH_AUTH_TOKEN_FILE: join(folder, "auth-token"),
      GRAPH_TLS_CERTIFICATE: join(folder, "tls", "node.crt"),
      GRAPH_TLS_PRIVATE_KEY: join(folder, "tls", "node.key"),
      GRAPH_BOLT_ADDR: `127.0.0.1:${port}`,
      GRAPH_ADVERTISED_BOLT_ADDR: `127.0.0.1:${port}`,
      GRAPH_HTTP_ADDR: "127.0.0.1:0",
      GRAPH_ADMIN_ADDR: "127.0.0.1:0",
    });
    expect(readdirSync(join(folder, "tls")).sort()).toEqual(["node.crt", "node.key"]);
    if (process.platform !== "win32") expect(statSync(join(folder, "tls", "node.key")).mode & 0o777).toBe(0o600);
  },
);

it.skipIf(!openssl)("reports a node that rejects the project's token as store_not_started", async () => {
  vi.spyOn(HydraDBStore.prototype, "initialize").mockRejectedValue(
    new StoreError("authentication failed", { code: "store_auth_failed" }),
  );
  const store = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb" })) as LocalHydraDBStore;
  const { server, port } = await boltServer(projectCert(store.folder));
  (store as { port: number }).port = port;
  const raised = await store.initialize().catch((exc: unknown) => exc);
  server.close();
  expect([(raised as StoreError).code, (raised as StoreError).field]).toEqual(["store_not_started", "store"]);
  expect((raised as StoreError).message).toBe(
    `the node at bolt://127.0.0.1:${port} rejected this project's token, so another project's HydraDB node or ` +
      `another Bolt service holds port ${port}; stop it (a node SelfGraph started with docker is the container ` +
      `selfgraph-hydradb-${port}), then start this project's node with: ${startCommand(store.folder, port)}`,
  );
  await store.close();
});

it("never truncates or removes a token draft another thread is writing", () => {
  const folder = defaultStorePath("hydradb");
  mkdirSync(folder, { recursive: true });
  const theirs = join(folder, `auth-token.${process.pid}`);
  writeFileSync(theirs, "theirs\n");
  expect(/^[0-9a-f]{64}$/.test(nodeToken(folder))).toBe(true);
  expect([readFileSync(theirs, "utf8"), readdirSync(folder).length]).toEqual(["theirs\n", 4]);
});

const PORT_READER =
  'const { readFileSync } = await import("node:fs");\n' +
  'console.log(JSON.parse(readFileSync(process.argv[1] + "/node.json", "utf8")).port);\n';

const DIST = join(import.meta.dirname, "../dist/index.js");

const RACER =
  `const { buildGraph, DEFAULT_SETTINGS } = await import(${JSON.stringify(DIST)});\n` +
  'const { existsSync, writeFileSync } = await import("node:fs");\n' +
  "const [gate] = process.argv.slice(1);\n" +
  'writeFileSync(gate + "/" + process.pid, "");\n' +
  'while (!existsSync(gate + "/go")) await new Promise((done) => setTimeout(done, 1));\n' +
  'const graph = buildGraph({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "1" });\n' +
  "await graph.readiness();\n" +
  "await graph.close();\n";

/**
 * Release count child processes into the node start at the same moment, so all of them race for the lock.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param count (number): the number of processes to race.
 * @return (Promise<ChildProcess[]>): the running children.
 */
async function race(folder: string, count: number): Promise<ChildProcess[]> {
  const gate = join(folder, "gate");
  mkdirSync(gate);
  const children = Array.from({ length: count }, () =>
    spawn(process.execPath, ["--input-type=module", "-e", RACER, gate], {
      cwd: app,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  const deadline = Date.now() + 60_000;
  while (readdirSync(gate).length < count && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 1));
  }
  writeFileSync(join(gate, "go"), "");
  return children;
}

/**
 * Wait for a child to exit and collect what it wrote.
 *
 * @param child (ChildProcess): the child.
 * @return (Promise<[number | null, string, string]>): its exit code, stdout, and stderr.
 */
function exited(child: ChildProcess): Promise<[number | null, string, string]> {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.once("close", (code) => resolve([code, out, err]));
  });
}

/**
 * Answer Bolt handshakes over TLS with the project's key on a port, about a delay after the fake docker records its
 * first run.
 *
 * @param port (number): the port to serve.
 * @param tries (string): the file that holds a line per docker run, in the project's HydraDB folder.
 * @param delay (number): the milliseconds between the run and the node listening.
 * @return ({ ready: Promise<void>; stop: () => void }): when it listens, and how to stop it.
 */
function serveNode(port: number, tries: string, delay: number): { ready: Promise<void>; stop: () => void } {
  let server: Server | null = null;
  let stopped = false;
  const ready = (async () => {
    while (!existsSync(tries) && !stopped) await new Promise((done) => setTimeout(done, 20));
    if (stopped) return;
    await new Promise((done) => setTimeout(done, delay));
    server = (await boltServer(dirname(tries), port)).server;
  })();
  return {
    ready,
    stop: () => {
      stopped = true;
      server?.close();
    },
  };
}

/**
 * Install a docker that records each run, exits 125 once the container name is taken, and reports it running.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @return ({ tries: string; launches: string }): the file that holds a line per docker run, and the one per launch.
 */
function fakeDocker(folder: string, port: number): { tries: string; launches: string } {
  const tries = join(folder, "tries");
  const launches = join(folder, "launches");
  vi.stubEnv("SG_TRIES", tries);
  vi.stubEnv("SG_LAUNCHES", launches);
  const conflict =
    `docker: Error response from daemon: Conflict. The container name "/selfgraph-hydradb-${port}" ` +
    'is already in use by container "0f0f".\\n';
  writeFileSync(
    join(bin, "docker"),
    "#!/bin/sh\n" +
      '[ "$1" = image ] && exit 0\n' +
      '[ "$1" = container ] && echo true && exit 0\n' +
      'echo tried >> "$SG_TRIES"\n' +
      'if [ -e "$SG_LAUNCHES" ]; then\n' +
      `  printf '${conflict}' >&2\n` +
      "  exit 125\n" +
      "fi\n" +
      'echo launched >> "$SG_LAUNCHES"\n' +
      "exit 0\n",
  );
  chmodSync(join(bin, "docker"), 0o755);
  return { tries, launches };
}

/**
 * The lines a file holds, empty when it does not exist.
 *
 * @param path (string): the file.
 * @return (string[]): its lines.
 */
function lines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").split(/\s+/).filter(Boolean) : [];
}

it.skipIf(process.platform === "win32" || !openssl)("launches one node when two callers start it at once", async () => {
  const folder = projectCert(defaultStorePath("hydradb"));
  const port = nodePort(folder);
  const { tries, launches } = fakeDocker(folder, port);
  const serving = serveNode(port, tries, 1000);
  try {
    const results = await Promise.all([ensureNode(folder, port, true), ensureNode(folder, port, true)]);
    expect(results.sort()).toEqual([
      [false, port],
      [true, port],
    ]);
  } finally {
    serving.stop();
    await serving.ready;
  }
  expect([lines(tries), lines(launches)]).toEqual([["tried"], ["launched"]]);
  expect(existsSync(join(folder, "node.lock"))).toBe(false);
});

it.skipIf(process.platform === "win32" || !existsSync(DIST) || !openssl)(
  "launches one node when several processes start it at once",
  async () => {
    const folder = projectCert(defaultStorePath("hydradb"));
    const port = nodePort(folder);
    const { tries, launches } = fakeDocker(folder, port);
    const serving = serveNode(port, tries, 500);
    const children = await race(folder, 4);
    try {
      const results = await Promise.all(children.map(exited));
      expect(results.map(([code, out]) => [code, out])).toEqual(Array(4).fill([0, ""]));
      const errors = results.map(([, , err]) => err).join("");
      expect(errors.split("selfgraph: starting this project's HydraDB node").length).toBe(2);
    } finally {
      serving.stop();
      await serving.ready;
    }
    expect([lines(tries), lines(launches)]).toEqual([["tried"], ["launched"]]);
    expect(existsSync(join(folder, "node.lock"))).toBe(false);
  },
);

it("waits for the lock another process holds", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const lock = join(folder, "node.lock");
  const held = `{"pid":${process.pid},"at":${Math.floor(Date.now() / 1000)}}`;
  writeFileSync(lock, held);
  let settled = false;
  const started = ensureNode(folder, port, true).then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await new Promise((done) => setTimeout(done, 1000));
  expect([settled, readFileSync(lock, "utf8")]).toEqual([false, held]);
  unlinkSync(lock);
  await started;
  const raised = await ensureNode(folder, port, true).catch((exc: unknown) => exc);
  expect((raised as StoreError).message).toContain("neither graph-node nor docker is on PATH");
});

it("leaves the write lease of a node another process is starting", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const lease = join(folder, "store", "graph", "data", "namespaces", "default", "graphs", "default", "_writer_leases");
  mkdirSync(join(lease, "v2"), { recursive: true });
  writeFileSync(join(lease, "v2", "cell-0"), "graph-node-0\nactive\n");
  const lock = join(folder, "node.lock");
  writeFileSync(lock, `{"pid":${process.pid},"at":${Math.floor(Date.now() / 1000)}}`);
  await expect(ensureNode(folder, port)).rejects.toThrow("start_local is off");
  const started = ensureNode(folder, port, true).catch((exc: unknown) => exc);
  await new Promise((done) => setTimeout(done, 1000));
  expect(existsSync(join(lease, "v2", "cell-0"))).toBe(true);
  unlinkSync(lock);
  expect(((await started) as StoreError).message).toContain("neither graph-node nor docker is on PATH");
  expect(existsSync(join(lease, "v2", "cell-0"))).toBe(false);
});

it.skipIf(process.platform === "win32" || !openssl)(
  "takes over a lock that cannot be parsed only once it is old",
  async () => {
    const folder = projectCert(defaultStorePath("hydradb"));
    const port = nodePort(folder);
    const { tries } = fakeDocker(folder, port);
    const lock = join(folder, "node.lock");
    writeFileSync(lock, "");
    const started = ensureNode(folder, port, true);
    await new Promise((done) => setTimeout(done, 1000));
    expect(lines(tries)).toEqual([]);
    unlinkSync(lock);
    const serving = serveNode(port, tries, 0);
    await started;
    serving.stop();
    await serving.ready;
    expect(lines(tries)).toEqual(["tried"]);
  },
);

it("takes over a lock past its age limit", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const lock = join(folder, "node.lock");
  writeFileSync(lock, `{"pid":${process.pid},"at":${Math.floor(Date.now() / 1000)}}`);
  const old = new Date(Date.now() - (LOCK_LIMITS.stale + 1) * 1000);
  utimesSync(lock, old, old);
  const raised = await ensureNode(folder, port, true).catch((exc: unknown) => exc);
  expect((raised as StoreError).message).toContain("neither graph-node nor docker is on PATH");
  expect(existsSync(lock)).toBe(false);
});

it.skipIf(process.platform === "win32")("keeps a held lock fresh while its holder starts the node", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const tries = join(folder, "tries");
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh\n[ "$1" = image ] && exit 0\necho tried >> "${tries}"\n"${process.execPath}" -e "setTimeout(() => {}, 2000)"\nexit 1\n`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  const limits = { ...LOCK_LIMITS };
  Object.assign(LOCK_LIMITS, { stale: 1, refresh: 0.2 });
  try {
    const first = ensureNode(folder, port, true).catch((exc: unknown) => exc);
    await new Promise((done) => setTimeout(done, 1500));
    const second = ensureNode(folder, port, true).catch((exc: unknown) => exc);
    await new Promise((done) => setTimeout(done, 300));
    expect(lines(tries)).toEqual(["tried"]);
    for (const raised of await Promise.all([first, second])) {
      expect((raised as StoreError).message).toContain("docker could not start");
    }
  } finally {
    Object.assign(LOCK_LIMITS, limits);
  }
  expect(existsSync(join(folder, "node.lock"))).toBe(false);
});

it("takes over a lock that is not UTF-8 only once it is old", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const lock = join(folder, "node.lock");
  writeFileSync(lock, Buffer.from([0xff, 0xfe]));
  const started = ensureNode(folder, port, true).catch((exc: unknown) => exc);
  await new Promise((done) => setTimeout(done, 1000));
  expect(readFileSync(lock)).toEqual(Buffer.from([0xff, 0xfe]));
  const old = new Date(Date.now() - (LOCK_LIMITS.stale + 1) * 1000);
  utimesSync(lock, old, old);
  expect(((await started) as StoreError).message).toContain("neither graph-node nor docker is on PATH");
  expect(existsSync(lock)).toBe(false);
});

it.skipIf(process.platform === "win32")("takes over a lock whose pid is dead", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const dead = spawnSync(process.execPath, ["-e", ""]);
  if (typeof dead.pid !== "number") throw new Error("the dead process has no pid");
  const lock = join(folder, "node.lock");
  writeFileSync(lock, `{"pid":${dead.pid},"at":${Math.floor(Date.now() / 1000)}}`);
  const raised = await ensureNode(folder, port, true).catch((exc: unknown) => exc);
  expect((raised as StoreError).message).toContain("neither graph-node nor docker is on PATH");
  expect(existsSync(lock)).toBe(false);
});

it.skipIf(process.platform === "win32")("finds docker only as a file in a non-empty PATH entry", async () => {
  const app = process.cwd();
  const calls = join(bin, "calls");
  for (const name of ["docker", "graph-node"]) {
    writeFileSync(join(app, name), `#!/bin/sh\necho "${name} $1" >> ${calls}\nexit 1\n`);
    chmodSync(join(app, name), 0o755);
    mkdirSync(join(bin, name));
  }
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  vi.mocked(process.cwd).mockRestore();
  const cwd = process.cwd();
  process.chdir(app);
  try {
    for (const path of [`${bin}:`, `:${bin}`, `${bin}::${bin}`, ""]) {
      vi.stubEnv("PATH", path);
      expect(canStartNode()).toBe(false);
      const raised = await ensureNode(folder, port, true).catch((exc: unknown) => exc);
      expect((raised as StoreError).message).toContain("neither graph-node nor docker is on PATH");
    }
    expect(existsSync(calls)).toBe(false);
  } finally {
    process.chdir(cwd);
  }
});

it.skipIf(process.platform === "win32")("fails at once with docker's error when docker run fails", async () => {
  writeFileSync(
    join(bin, "docker"),
    "#!/bin/sh\nprintf 'docker: Cannot connect to the Docker daemon.\\nSee docker run --help.\\n' >&2\nexit 1\n",
  );
  chmodSync(join(bin, "docker"), 0o755);
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const raised = await ensureNode(folder, port, true).catch((exc: unknown) => exc);
  expect([(raised as StoreError).code, (raised as StoreError).message]).toEqual([
    "store_not_started",
    `docker could not start the HydraDB node for this project at bolt://127.0.0.1:${port}: docker: Cannot connect ` +
      "to the Docker daemon. See docker run --help.",
  ]);
  expect(readFileSync(join(folder, "node.log"), "utf8")).toContain("Cannot connect to the Docker daemon.");
});

it.skipIf(process.platform === "win32")("fails at once when the node's container exits at start", async () => {
  writeFileSync(
    join(bin, "docker"),
    '#!/bin/sh\n[ "$1" = run ] && echo 3f2a9c1d0e7b\n[ "$1" = container ] && exit 1\nexit 0\n',
  );
  chmodSync(join(bin, "docker"), 0o755);
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const raised = (await ensureNode(folder, port, true).catch((exc: unknown) => exc)) as StoreError;
  expect([raised.code, raised.field, raised.message]).toEqual([
    "store_not_started",
    "store",
    `the docker container selfgraph-hydradb-${port} exited before the HydraDB node for this project listened at ` +
      `bolt://127.0.0.1:${port}, and docker removed it with its output; run it in the foreground to see why: ` +
      startCommand(folder, port).replace(" -d ", " "),
  ]);
});

it.skipIf(process.platform === "win32" || !openssl)("fails at once when graph-node exits at start", async () => {
  symlinkSync(openssl!, join(bin, "openssl"));
  writeFileSync(join(bin, "graph-node"), "#!/bin/sh\necho 'graph-node: cannot open the store' >&2\nexit 3\n");
  chmodSync(join(bin, "graph-node"), 0o755);
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  const log = join(folder, "node.log");
  nodeToken(folder);
  const raised = (await ensureNode(folder, port, true).catch((exc: unknown) => exc)) as StoreError;
  expect([raised.code, raised.message]).toEqual([
    "store_not_started",
    `graph-node exited with status 3 before the HydraDB node for this project listened at ` +
      `bolt://127.0.0.1:${port}; see ${pyRepr(log)}`,
  ]);
  expect(readFileSync(log, "utf8")).toContain("cannot open the store");
});

it.skipIf(process.platform === "win32")("pulls a missing image with a note and a time limit", async () => {
  const calls = join(bin, "calls");
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh\necho "$1" >> ${calls}\n[ "$1" = image ] && exit "\${IMAGE_STATUS:-1}"\n` +
      `[ "$1" = pull ] && exec ${process.execPath} -e "setTimeout(() => {}, 5000)"\nexit 0\n`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  const pull = DOCKER_LIMITS.pull;
  DOCKER_LIMITS.pull = 1;
  const note = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const folder = defaultStorePath("hydradb");
    const port = nodePort(folder);
    nodeToken(folder);
    const raised = await ensureNode(folder, port, true).catch((exc: unknown) => exc);
    expect([(raised as StoreError).code, (raised as StoreError).message]).toEqual([
      "store_not_started",
      `\`docker pull\` did not finish within 1 seconds, so the HydraDB node for this project at ` +
        `bolt://127.0.0.1:${port} did not start; check that Docker runs and can reach ghcr.io, then retry`,
    ]);
    expect(note.mock.calls.filter(([text]) => String(text).startsWith("selfgraph:"))).toEqual([
      [`selfgraph: starting this project's HydraDB node with docker at bolt://127.0.0.1:${port}\n`],
      ["selfgraph: pulling HydraDB image (~180 MB), first run only\n"],
    ]);
    expect(readFileSync(calls, "utf8").split("\n").filter(Boolean)).toEqual(["image", "pull"]);
  } finally {
    DOCKER_LIMITS.pull = pull;
    note.mockRestore();
  }
});

it.skipIf(process.platform === "win32")("keeps the store in a Docker volume from start_local volume on", async () => {
  const calls = join(bin, "calls");
  for (const name of ["docker", "graph-node", "openssl"]) {
    writeFileSync(
      join(bin, name),
      `#!/bin/sh\nprintf "%s\\n" "${name} $*" >> ${calls}\n[ "$2" = -d ] && exit 1\nexit 0\n`,
    );
    chmodSync(join(bin, name), 0o755);
  }
  const note = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const folder = defaultStorePath("hydradb");
    const settings = checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "volume" });
    expect(settings.start_local).toBe("volume");
    expect((buildStore(settings) as LocalHydraDBStore).start).toBe(true);
    const [port, volume] = [nodePort(folder), nodeVolume(folder)];
    await expect(ensureNode(folder, port, true)).rejects.toThrow("docker could not start");
    const [inspect, prepare, start] = readFileSync(calls, "utf8").split("\n").filter(Boolean);
    const owner = process.getuid && process.getgid ? `${process.getuid()}:${process.getgid()}` : "10001:10001";
    expect(inspect).toMatch(/^docker image inspect/);
    expect(prepare).toMatch(
      new RegExp(`^docker run --rm --user 0:0 --mount type=volume,src=${volume},dst=/vol --entrypoint sh`),
    );
    expect(
      prepare!.endsWith(
        'mkdir -p /vol/store /vol/cache && chown "$0" /vol/store /vol/cache && rm -f ' +
          `/vol/store/graph/data/namespaces/*/graphs/*/_writer_leases/*/* ${owner}`,
      ),
    ).toBe(true);
    expect(start).toContain(`--mount type=bind,src=${folder},dst=/data --mount type=volume,src=${volume},dst=/vol`);
    expect(start).toContain("-e LOCAL_PATH=/vol/store -e GRAPH_DATA_CACHE_DIR=/vol/cache");
    buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "1" }));
    expect(startLine(folder, port)).toContain(`type=volume,src=${volume},dst=/vol`);
  } finally {
    note.mockRestore();
  }
});

it("refuses start_local volume for a project whose store is in its folder", () => {
  const folder = defaultStorePath("hydradb");
  nodeToken(folder);
  writeFileSync(join(folder, "store", "manifest"), "data");
  const raised = (() => {
    try {
      buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "volume" }));
    } catch (exc) {
      return exc;
    }
  })() as ValidationError;
  const store = join(folder, "store");
  expect([raised.code, raised.field, raised.message]).toEqual([
    "invalid_setting",
    "start_local",
    `start_local volume keeps a new store in a Docker volume, but this project's HydraDB store is already in ` +
      `${pyRepr(store)}; leave start_local on without volume to keep using it, or export a snapshot, move that ` +
      "folder away, and import the snapshot with start_local volume",
  ]);
  expect(startLine(folder, nodePort(folder))).not.toContain("type=volume");
  expect(() => checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "vol" })).toThrow(
    "start_local must be true, false, or volume (1, true, yes, on, 0, false, no, off, volume), got 'vol'",
  );
});

it.skipIf(!openssl)("drops the write leases a killed node left when no node answers, and keeps its data", async () => {
  const folder = projectCert(defaultStorePath("hydradb"));
  const graph = join(folder, "store", "graph", "data", "namespaces", "default", "graphs", "default");
  const lease = join(graph, "_writer_leases", "v2", "cell-0");
  const data = join(graph, "cell-0", "wal", "1.sst");
  for (const path of [lease, data]) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "graph-node-0\nactive\n");
  }
  const { server, port } = await boltServer(folder);
  await ensureNode(folder, port);
  server.close();
  expect(existsSync(lease)).toBe(true);
  await expect(ensureNode(folder, nodePort(folder))).rejects.toThrow(StoreError);
  expect([existsSync(lease), existsSync(data)]).toEqual([false, true]);
});

describe.skipIf(!openssl)("a started node accepting writes", () => {
  const handshakeServer = async (): Promise<{ close: () => void; port: number }> => {
    const { server, port } = await boltServer(projectCert(defaultStorePath("hydradb")));
    return { close: () => server.close(), port };
  };

  const probeStore = (port: number): LocalHydraDBStore => {
    const store = buildStore(
      checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "1" }),
    ) as LocalHydraDBStore;
    (store as { port: number }).port = port;
    return store;
  };

  const silentStore = async (start_local: string): Promise<[LocalHydraDBStore, string]> => {
    const store = buildStore(
      checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local }),
    ) as LocalHydraDBStore;
    expect((store as unknown as { readTimeout: number }).readTimeout).toBe(30);
    const never = (): Promise<never> => new Promise<never>(() => undefined);
    const session = { run: () => Object.assign(never(), { keys: never }), close: async () => undefined };
    await (store as unknown as { driver: { close: () => Promise<void> } }).driver.close();
    Object.assign(store, {
      driver: { session: () => session, verifyConnectivity: async () => undefined, close: async () => undefined },
      readTimeout: 0.25,
      ensure: async () => false,
      useRelay: async () => null,
    });
    const log = pyRepr(join(store.folder, "node.log"));
    const message =
      `the server at bolt://127.0.0.1:${store.port} sent no reply within 0.25 seconds; check that it is running and ` +
      `not stalled (this project's node logs to ${log}, and a node SelfGraph started with docker shows its log ` +
      `with: docker logs selfgraph-hydradb-${store.port}), or raise read_timeout for slow queries`;
    return [store, message];
  };

  it("waits for a local write lease before applying a write", async () => {
    const store = probeStore(1);
    const internal = store as unknown as {
      lease: () => Promise<{ fence: number; holder: string } | null>;
      setLease: () => Promise<boolean>;
      freeLease: () => Promise<void>;
    };
    const lease = vi
      .spyOn(internal, "lease")
      .mockRejectedValueOnce(new StoreError("No write service available for pool 0", { code: "store_unreachable" }))
      .mockResolvedValue(null);
    vi.spyOn(internal, "setLease").mockResolvedValue(true);
    vi.spyOn(internal, "freeLease").mockResolvedValue();
    const writes: string[] = [];
    await store.holdWriters(async () => {
      writes.push("applied");
    });
    expect([lease.mock.calls.length, writes]).toEqual([2, ["applied"]]);
    await store.close();
  });

  it("returns a retryable error when local write startup exceeds its wait", async () => {
    const store = probeStore(1);
    const internal = store as unknown as { lease: () => Promise<{ fence: number; holder: string } | null> };
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (clock += 61_000));
    vi.spyOn(internal, "lease").mockRejectedValue(
      new StoreError("No write service available for pool 0", { code: "store_unreachable" }),
    );
    const raised = await store.holdWriters(async () => undefined).catch((exc: unknown) => exc);
    vi.restoreAllMocks();
    expect(raised).toBeInstanceOf(StoreError);
    expect([(raised as StoreError).code, (raised as StoreError).retryable, (raised as Error).message]).toEqual([
      "connection_lost",
      true,
      "the local HydraDB node for this project at bolt://127.0.0.1:1 is still recovering after an unclean stop " +
        "and did not accept its write lease within 60 seconds; retry the write",
    ]);
    await store.close();
  });

  it("fails a call with where the log is when the local node never answers", async () => {
    const [store, message] = await silentStore("0");
    const calls = [
      () => store.initialize(),
      () => store.runCypher("RETURN 1"),
      () => store.holdWriters(async () => expect.fail("the write must not run without a lease")),
    ];
    for (const call of calls) {
      const started = performance.now();
      const raised = await call().catch((exc: unknown) => exc);
      expect(performance.now() - started).toBeLessThan(3000);
      expect([(raised as StoreError).code, (raised as Error).message]).toEqual(["store_unreachable", message]);
    }
    await store.close();
  }, 10_000);

  it("retries a local node that starts silent only until the start deadline", async () => {
    const [store, message] = await silentStore("1");
    const t0 = Date.now();
    const ticks = [0, 30_000, 61_000];
    const now = vi.spyOn(Date, "now").mockImplementation(() => t0 + (ticks.length > 1 ? ticks.shift()! : ticks[0]!));
    const started = performance.now();
    const raised = await store.initialize().catch((exc: unknown) => exc);
    now.mockRestore();
    expect(performance.now() - started).toBeGreaterThan(450);
    expect([(raised as StoreError).code, (raised as Error).message]).toEqual(["store_unreachable", message]);
    await store.close();
  }, 10_000);

  it("waits only the contention deadline when a live writer holds the local lease", async () => {
    const store = probeStore(1);
    const internal = store as unknown as { lease: () => Promise<{ fence: number; holder: string } | null> };
    let clock = 0;
    let fence = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (clock += 1_000));
    vi.spyOn(internal, "lease").mockImplementation(async () => ({ fence: ++fence, holder: "other" }));
    const raised = await store.holdWriters(async () => undefined).catch((exc: unknown) => exc);
    vi.restoreAllMocks();
    expect([(raised as StoreError).code, clock < 10_000]).toEqual(["write_conflict", true]);
    await store.close();
  });

  const spyExec = () =>
    vi.spyOn(
      HydraDBStore.prototype as unknown as {
        exec: (query: string, params?: Record<string, unknown> | null) => Promise<unknown>;
      },
      "exec",
    );

  it("polls a started node until it accepts writes", async () => {
    const calls: string[] = [];
    const cause = new Error("write rejected");
    (cause as { code?: string }).code = "Neo.ClientError.Cluster.NotALeader";
    vi.spyOn(HydraDBStore.prototype, "initialize").mockResolvedValue(undefined);
    spyExec().mockImplementation(async (query: string) => {
      calls.push(query);
      if (calls.length === 1) {
        throw new StoreError("could not connect to bolt://127.0.0.1:1: No write service available for pool 0", {
          code: "store_unreachable",
        });
      }
      if (calls.length === 2) {
        throw new StoreError("HydraDB query failed: write rejected", { cause, code: "query_failed" });
      }
      return { rows: [] };
    });
    const server = await handshakeServer();
    const store = probeStore(server.port);
    await store.initialize();
    server.close();
    expect(calls.length).toBe(3);
    expect(calls.every((query) => query.includes("MERGE") && query.includes("_SgInit"))).toBe(true);
    await store.close();
  });

  it("fails with store_not_started when a started node never accepts writes", async () => {
    vi.spyOn(HydraDBStore.prototype, "initialize").mockResolvedValue(undefined);
    spyExec().mockRejectedValue(
      new StoreError("could not connect to bolt://127.0.0.1:1: No write service available for pool 0", {
        code: "store_unreachable",
      }),
    );
    const now = vi.spyOn(Date, "now");
    const t0 = Date.now();
    let tick = 0;
    now.mockImplementation(() => t0 + [0, 30_000, 61_000, 61_000, 61_000][Math.min(tick++, 4)]);
    const server = await handshakeServer();
    const store = probeStore(server.port);
    const raised = await store.initialize().catch((exc: unknown) => exc);
    server.close();
    expect([(raised as StoreError).code, (raised as StoreError).field]).toEqual(["store_not_started", "store"]);
    expect((raised as StoreError).message).toBe(
      `the HydraDB node for this project at bolt://127.0.0.1:${server.port} did not accept writes within 60 ` +
        `seconds; see ${pyRepr(join(store.folder, "node.log"))}`,
    );
    await store.close();
  });

  it("fails at once on a real error and on a rejected token without probing writes", async () => {
    const calls: string[] = [];
    vi.spyOn(HydraDBStore.prototype, "initialize").mockResolvedValue(undefined);
    spyExec().mockImplementation(async (query: string) => {
      calls.push(query);
      throw new StoreError("HydraDB query failed: syntax error", { code: "query_failed" });
    });
    const server = await handshakeServer();
    let store = probeStore(server.port);
    let raised = await store.initialize().catch((exc: unknown) => exc);
    expect([(raised as StoreError).code, calls.length]).toEqual(["query_failed", 1]);
    await store.close();

    vi.spyOn(HydraDBStore.prototype, "initialize").mockRejectedValue(
      new StoreError("authentication failed", { code: "store_auth_failed" }),
    );
    calls.length = 0;
    store = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb" })) as LocalHydraDBStore;
    (store as { port: number }).port = server.port;
    raised = await store.initialize().catch((exc: unknown) => exc);
    server.close();
    expect([(raised as StoreError).code, (raised as StoreError).field, calls.length]).toEqual([
      "store_not_started",
      "store",
      0,
    ]);
    expect((raised as StoreError).message).toContain("rejected this project's token");
    await store.close();
  });

  it("names the leftover write lease when a node fails every write with an internal error", async () => {
    const calls: string[] = [];
    vi.spyOn(HydraDBStore.prototype, "initialize").mockResolvedValue(undefined);
    spyExec().mockImplementation(async (query: string) => {
      calls.push(query);
      throw new StoreError(
        "HydraDB query failed: {neo4j_code: Neo.DatabaseError.General.UnknownError} " +
          "{message: internal query execution error}",
        { code: "query_failed" },
      );
    });
    const server = await handshakeServer();
    const store = probeStore(server.port);
    const raised = await store.initialize().catch((exc: unknown) => exc);
    const port = server.port;
    expect([(raised as StoreError).code, (raised as StoreError).field, calls.length]).toEqual([
      "store_not_started",
      "store",
      1,
    ]);
    expect((raised as StoreError).message).toBe(
      `the HydraDB node for this project at bolt://127.0.0.1:${port} answers but fails every write with an ` +
        `internal error; ${pyRepr(join(store.folder, "node.log"))} names the cause, most often a write lease that ` +
        "a node stopped without a clean shutdown left in " +
        `${pyRepr(join(store.folder, "store"))}; for that, stop the node (a node SelfGraph started with docker ` +
        `stops with: docker stop selfgraph-hydradb-${port}), and SelfGraph deletes the lease and starts it again ` +
        "on the next call",
    );
    await store.close();
    writeFileSync(join(store.folder, "volume"), `${nodeVolume(store.folder)}\n`);
    const volume = probeStore(port);
    const leased = await volume.initialize().catch((exc: unknown) => exc);
    expect((leased as StoreError).message).toContain(
      `shutdown left in the Docker volume ${nodeVolume(store.folder)}; for that`,
    );
    await volume.close();

    vi.spyOn(HydraDBStore.prototype, "initialize").mockRejectedValue(
      new StoreError("HydraDB query failed: {message: internal query execution error}", { code: "query_failed" }),
    );
    const reading = probeStore(port);
    const failed = await reading.initialize().catch((exc: unknown) => exc);
    expect((failed as StoreError).code).toBe("query_failed");
    await reading.close();
    server.close();
  });

  it.skipIf(process.platform === "win32")("gives a slow launch its own listen and write budget", async () => {
    let ready = false;
    let offset = 0;
    const real = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => real + offset);
    const control = createServer((socket) => {
      offset += 70_000;
      ready = true;
      socket.end();
    });
    const folder = projectCert(defaultStorePath("hydradb"));
    const node = createTlsServer(
      { key: readFileSync(join(folder, "tls", "node.key")), cert: readFileSync(nodeCert(folder)) },
      (socket) => socket.once("data", () => socket.end(Buffer.alloc(4))),
    );
    const server = createServer((socket) => {
      if (!ready) socket.end();
      else node.emit("connection", socket);
    });
    await Promise.all([
      new Promise<void>((done) => control.listen(0, "127.0.0.1", done)),
      new Promise<void>((done) => server.listen(0, "127.0.0.1", done)),
    ]);
    const controlPort = (control.address() as { port: number }).port;
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/sh\nexec "${process.execPath}" -e "require('node:net').connect(${controlPort}, '127.0.0.1')"\n`,
    );
    chmodSync(join(bin, "docker"), 0o755);
    vi.spyOn(HydraDBStore.prototype, "initialize").mockResolvedValue(undefined);
    const calls: string[] = [];
    spyExec().mockImplementation(async (query: string) => {
      calls.push(query);
      if (calls.length === 1) {
        throw new StoreError("could not connect to bolt://127.0.0.1:1: No write service available for pool 0", {
          code: "store_unreachable",
        });
      }
      return { rows: [] };
    });
    const store = probeStore((server.address() as { port: number }).port);
    try {
      await store.initialize();
      expect(calls).toHaveLength(2);
      expect(calls.every((query) => query.includes("MERGE") && query.includes("_SgInit"))).toBe(true);
    } finally {
      control.close();
      server.close();
      now.mockRestore();
      await store.close();
    }
  });
});

/**
 * A server bound to a port on 127.0.0.1 that accepts no connection.
 *
 * @param port (number): the port.
 * @return (Promise<Server>): the server.
 */
async function hold(port: number): Promise<Server> {
  const held = createServer();
  held.maxConnections = 0;
  await new Promise<void>((done) => held.listen(port, "127.0.0.1", done));
  return held;
}

/**
 * Let every store open and accept writes without a real node behind it.
 *
 * @return (void): nothing.
 */
function probeOk(): void {
  vi.spyOn(HydraDBStore.prototype, "initialize").mockResolvedValue(undefined);
  vi.spyOn(
    HydraDBStore.prototype as unknown as { exec: (query: string) => Promise<unknown> },
    "exec",
  ).mockResolvedValue([]);
}

it("counts a recorded port only as an integer from 21000 to 29999", () => {
  const folder = tempDir("selfgraph-port-");
  const hashed = nodePort(folder);
  const written = [
    "21000",
    "29999",
    "21000.0",
    "21000.5",
    "2.1e4",
    "true",
    '"21000"',
    "null",
    "20999",
    "30000",
    "70000",
  ];
  const ports = written.map((port) => {
    writeFileSync(join(folder, "node.json"), `{"port":${port},"pid":null,"container":null,"started_at":null}`);
    return nodePort(folder);
  });
  expect(ports).toEqual([21000, 29999, ...Array(9).fill(hashed)]);
});

it("skips a port another server holds when it moves a project", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const foreign = (await boltServer(null, port + 1)).server;
  const held = await hold(port + 2);
  try {
    expect(await freePort(folder, port)).toBe(port + 3);
    expect(JSON.parse(readFileSync(join(folder, "node.json"), "utf8")).port).toBe(port + 3);
  } finally {
    foreign.close();
    held.close();
  }
});

it.skipIf(process.platform === "win32" || !openssl)(
  "starts on the next free port when another server holds its port",
  async () => {
    const folder = projectCert(defaultStorePath("hydradb"));
    const port = nodePort(folder);
    const { tries, launches } = fakeDocker(folder, port + 2);
    const { server: foreign, seen } = await boltServer(null, port);
    const held = await hold(port + 1);
    const serving = serveNode(port + 2, tries, 0);
    probeOk();
    const store = buildStore(
      checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "1" }),
    ) as LocalHydraDBStore;
    try {
      await store.initialize();
      expect(store.port).toBe(port + 2);
      expect(JSON.parse(readFileSync(join(folder, "node.json"), "utf8"))).toEqual({
        port: port + 2,
        pid: null,
        container: `selfgraph-hydradb-${port + 2}`,
        started_at: expect.any(Number),
      });
      if (existsSync(DIST)) {
        const fresh = exited(
          spawn(process.execPath, ["--input-type=module", "-e", PORT_READER, folder], {
            cwd: app,
            env: { ...process.env },
            stdio: ["ignore", "pipe", "pipe"],
          }),
        );
        expect(await fresh).toEqual([0, `${port + 2}\n`, ""]);
      }
      expect(seen.some((first) => first.subarray(0, 4).toString("hex") === "6060b017")).toBe(false);
    } finally {
      serving.stop();
      await serving.ready;
      foreign.close();
      held.close();
      await store.close();
    }
    expect([lines(tries), lines(launches)]).toEqual([["tried"], ["launched"]]);
  },
);

it.skipIf(process.platform === "win32" || !openssl)(
  "moves stores of one project opened in turn off a taken port to one node",
  async () => {
    const folder = projectCert(defaultStorePath("hydradb"));
    const port = nodePort(folder);
    const { tries, launches } = fakeDocker(folder, port + 1);
    const foreign = (await boltServer(null, port)).server;
    const serving = serveNode(port + 1, tries, 0);
    probeOk();
    const settings = checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "1" });
    const stores = [buildStore(settings), buildStore(settings)] as LocalHydraDBStore[];
    try {
      for (const store of stores) await store.initialize();
      expect(stores.map((store) => store.port)).toEqual([port + 1, port + 1]);
      expect(JSON.parse(readFileSync(join(folder, "node.json"), "utf8")).port).toBe(port + 1);
    } finally {
      serving.stop();
      await serving.ready;
      foreign.close();
      for (const store of stores) await store.close();
    }
    expect(lines(launches)).toEqual(["launched"]);
  },
);

it.skipIf(process.platform === "win32" || !openssl)(
  "records the container in node.json without the token",
  async () => {
    const folder = projectCert(defaultStorePath("hydradb"));
    const port = nodePort(folder);
    const token = nodeToken(folder);
    const { tries } = fakeDocker(folder, port);
    const serving = serveNode(port, tries, 0);
    try {
      await ensureNode(folder, port, true);
    } finally {
      serving.stop();
      await serving.ready;
    }
    const written = readFileSync(join(folder, "node.json"), "utf8");
    expect(written).toMatch(
      new RegExp(`^\\{"port":${port},"pid":null,"container":"selfgraph-hydradb-${port}","started_at":\\d+\\}$`),
    );
    expect(written).not.toContain(token);
  },
);

it.skipIf(process.platform === "win32" || !openssl)(
  "records the graph-node pid in node.json without the token",
  async () => {
    symlinkSync(openssl!, join(bin, "openssl"));
    writeFileSync(join(bin, "graph-node"), FAKE_NODE);
    chmodSync(join(bin, "graph-node"), 0o755);
    const folder = defaultStorePath("hydradb");
    const port = nodePort(folder);
    const token = nodeToken(folder);
    await ensureNode(folder, port, true);
    const written = readFileSync(join(folder, "node.json"), "utf8");
    expect(written).toMatch(new RegExp(`^\\{"port":${port},"pid":\\d+,"container":null,"started_at":\\d+\\}$`));
    expect(written).not.toContain(token);
    expect(existsSync(join(folder, "node.lock"))).toBe(false);
  },
);

it.skipIf(!openssl)("names the started node in the error for a node that rejects the token", async () => {
  vi.spyOn(HydraDBStore.prototype, "initialize").mockRejectedValue(
    new StoreError("authentication failed", { code: "store_auth_failed" }),
  );
  const { server, port } = await boltServer(projectCert(defaultStorePath("hydradb")));
  const store = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb" })) as LocalHydraDBStore;
  store.port = port;
  writeNode(store.folder, port, 4242);
  const raised = await store.initialize().catch((exc: unknown) => exc);
  expect((raised as StoreError).message).toBe(
    `the node at bolt://127.0.0.1:${port} rejected this project's token, so another project's HydraDB node or ` +
      `another Bolt service holds port ${port}; stop it (a node SelfGraph started for this project is the ` +
      `graph-node process with pid 4242), then start this project's node with: ${startCommand(store.folder, port)}`,
  );
  for (const record of [
    `{"port":${port + 1},"pid":4242}`,
    `{"port":${port}.0,"pid":4242}`,
    `{"port":${port},"pid":4242.0}`,
    `{"port":${port},"pid":true}`,
    `{"port":${port},"pid":"4242"}`,
  ]) {
    writeFileSync(join(store.folder, "node.json"), record);
    const again = await store.initialize().catch((exc: unknown) => exc);
    expect([
      record,
      (again as StoreError).message.split("a node SelfGraph started with docker is the container ").length,
    ]).toEqual([record, 2]);
  }
  server.close();
  await store.close();
});

/**
 * The store_not_started message for a server on the project's port that does not prove its certificate.
 *
 * @param port (number): the port.
 * @return (string): the message.
 */
function notThisNode(port: number): string {
  return (
    `a server on bolt://127.0.0.1:${port} did not prove with this project's TLS certificate that it is this ` +
    "project's HydraDB node, so SelfGraph did not send it the project's token; another project's node or another " +
    `service holds port ${port}: stop it (a node SelfGraph started with docker is the container ` +
    `selfgraph-hydradb-${port}), then retry`
  );
}

it.skipIf(!openssl)("never sends a Bolt message to a server without the project's certificate", async () => {
  vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
  const folder = defaultStorePath("hydradb");
  nodeToken(folder);
  const other = projectCert(join(tempDir("selfgraph-other-"), "other.hydradb"));
  for (const [makeCert, serverFolder] of [
    [false, null],
    [true, null],
    [true, other],
  ] as const) {
    if (makeCert) projectCert(folder);
    const { server, port, seen } = await boltServer(serverFolder);
    const raised = await ensureNode(folder, port).catch((exc: unknown) => exc);
    server.close();
    expect([(raised as StoreError).code, (raised as StoreError).field, (raised as StoreError).message]).toEqual([
      "store_not_started",
      "store",
      notThisNode(port),
    ]);
    expect(seen.some((first) => first.subarray(0, 4).toString("hex") === "6060b017")).toBe(false);
  }
});

it.skipIf(process.platform === "win32" || !openssl)("counts graph-node as a launcher only with openssl", () => {
  writeFileSync(join(bin, "graph-node"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(bin, "graph-node"), 0o755);
  expect(canStartNode()).toBe(false);
  symlinkSync(openssl!, join(bin, "openssl"));
  expect(canStartNode()).toBe(true);
});

it.skipIf(!openssl)("speaks Bolt to the local node only over TLS with the project's certificate", async () => {
  const { server, seen } = await boltServer();
  server.close();
  let store: LocalHydraDBStore | null = null;
  for (let trial = 0; store === null; trial++) {
    const folder = join(tempDir("selfgraph-tls-"), `p${trial}.hydradb`);
    const listened = await new Promise<boolean>((done) =>
      server.once("error", () => done(false)).listen(nodePort(folder), "127.0.0.1", () => done(true)),
    );
    if (listened) store = new LocalHydraDBStore(projectCert(folder));
  }
  const raised = await HydraDBStore.prototype.initialize.call(store).catch((exc: unknown) => exc);
  await store.close();
  server.close();
  expect(raised).toBeInstanceOf(StoreError);
  expect(seen.length > 0 && seen.every((first) => first[0] === 0x16)).toBe(true);
});

it.skipIf(!openssl)("relays the node's split handshake reply to the driver in one piece", async () => {
  vi.spyOn(HydraDBStore.prototype, "initialize").mockResolvedValue(undefined);
  const folder = projectCert(defaultStorePath("hydradb"));
  const node = createTlsServer(
    { key: readFileSync(join(folder, "tls", "node.key")), cert: readFileSync(nodeCert(folder)) },
    (socket) => {
      let first = true;
      socket.on("data", () => {
        if (!first) return;
        first = false;
        socket.write(Buffer.from("000001ff", "hex"));
        setTimeout(() => socket.write(Buffer.from("01000805050000", "hex")), 50);
      });
    },
  );
  await new Promise<void>((done) => node.listen(0, "127.0.0.1", done));
  const store = buildStore(
    checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "0" }),
  ) as LocalHydraDBStore;
  (store as { port: number }).port = (node.address() as { port: number }).port;
  await store.initialize();
  const relay = await (store as unknown as { relay: Promise<{ port: number }> }).relay;
  const chunks: string[] = [];
  const socket = connect(relay.port, "127.0.0.1", () => socket.write(Buffer.from("6060b017", "hex")));
  socket.on("data", (chunk) => chunks.push(chunk.toString("hex")));
  await new Promise((done) => setTimeout(done, 300));
  const closed = new Promise<boolean>((done) => socket.once("close", () => done(true)));
  await store.close();
  node.close();
  expect([chunks, await closed]).toEqual([["000001ff01000805050000"], true]);
});
