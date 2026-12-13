import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { delimiter, join } from "node:path";
import { StoreError, settingHint } from "../errors.js";
import { pyRepr, pySplit, pyStrip, shellQuote } from "../internal/py.js";
import { SecretStr } from "../models.js";
import { hiddenDriver } from "./bolt.js";
import { HydraDBStore } from "./hydradb.js";

export const IMAGE = "ghcr.io/hydra-db/hydradb:0.5.0";
const START_SECONDS = 60;
const LOCK_SECONDS = START_SECONDS + 10;
const PORT_MIN = 21000;
const PORT_COUNT = 9000;
const PORT_TRIES = 100;
const NAME_IN_USE = "is already in use";
const HANDSHAKE = Buffer.from("6060b01700000405000000040000000000000000", "hex");
const NODE_ENV = {
  CLOUD_PROVIDER: "local",
  GRAPH_ALLOW_PLAINTEXT: "true",
  GRAPH_NODE_LOG: "warn",
  RUST_MIN_STACK: "33554432",
};

/**
 * The Docker container name of a project's node on a port.
 *
 * @param port (number): the node's Bolt port.
 * @return (string): the name.
 */
function containerName(port: number): string {
  return `selfgraph-hydradb-${port}`;
}

/**
 * The record of the node this project started, empty when it has none.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (Record<string, unknown>): the port, the pid or container, and started_at it holds, or nothing.
 */
function nodeRecord(folder: string): Record<string, unknown> {
  try {
    const record: unknown = JSON.parse(readFileSync(join(folder, "node.json"), "utf8"));
    return typeof record === "object" && record !== null ? (record as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Write the port, the started pid or container, and the time, to the project's node.json.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @param pid (number | null): the pid of the graph-node process SelfGraph started, or null.
 * @param container (string | null): the Docker container SelfGraph started, or null.
 * @return (void): nothing.
 */
export function writeNode(
  folder: string,
  port: number,
  pid: number | null = null,
  container: string | null = null,
): void {
  const started_at = pid === null && container === null ? null : Math.floor(Date.now() / 1000);
  const record = { port, pid, container, started_at };
  const path = join(folder, "node.json");
  const draft = `${path}.${randomBytes(8).toString("hex")}`;
  writeFileSync(draft, JSON.stringify(record));
  renameSync(draft, path);
}

/**
 * The Bolt port of a project's local HydraDB node: the one node.json holds, else derived from its folder.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (number): a port from 21000 to 29999.
 */
export function nodePort(folder: string): number {
  const saved = nodeRecord(folder).port;
  if (typeof saved === "number") return saved;
  return PORT_MIN + (Number.parseInt(createHash("sha256").update(folder).digest("hex").slice(0, 8), 16) % PORT_COUNT);
}

/**
 * Read the project's node token, first creating the folder, its store and cache directories, and the token.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (string): the token the node checks.
 */
export function nodeToken(folder: string): string {
  for (const sub of ["store", "cache"]) mkdirSync(join(folder, sub), { recursive: true, mode: 0o700 });
  const path = join(folder, "auth-token");
  if (!existsSync(path)) {
    const draft = `${path}.${randomBytes(8).toString("hex")}`;
    writeFileSync(draft, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600, flag: "wx" });
    try {
      linkSync(draft, path);
    } catch (exc) {
      if ((exc as NodeJS.ErrnoException).code !== "EEXIST") throw exc;
    }
    unlinkSync(draft);
  }
  return pyStrip(readFileSync(path, "utf8"));
}

/**
 * The Docker command that starts the project's node with its data and token in the project's folder.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @return (string[]): the command and its arguments.
 */
export function startCommand(folder: string, port: number): string[] {
  const user = process.getuid && process.getgid ? ["--user", `${process.getuid()}:${process.getgid()}`] : [];
  const env = {
    ...NODE_ENV,
    LOCAL_PATH: "/data/store",
    GRAPH_DATA_CACHE_DIR: "/data/cache",
    GRAPH_AUTH_TOKEN_FILE: "/data/auth-token",
  };
  const flags = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  const mount = `type=bind,"src=${folder.replaceAll('"', '""')}",dst=/data`;
  const ports = ["-p", `127.0.0.1:${port}:7687`, "--mount", mount];
  return ["docker", "run", "-d", "--rm", "--name", containerName(port), ...user, ...ports, ...flags, IMAGE];
}

/**
 * The Docker command that starts the project's node, quoted for a POSIX shell.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @return (string): the command line.
 */
export function startLine(folder: string, port: number): string {
  return startCommand(folder, port).map(shellQuote).join(" ");
}

/**
 * Whether a Bolt server answers a handshake on the port, which a container's port proxy alone does not.
 *
 * @param port (number): the port on 127.0.0.1.
 * @return (Promise<boolean>): true once the server replies with its Bolt version.
 */
function listening(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host: "127.0.0.1", port, timeout: 1000 });
    let reply = 0;
    const finish = (up: boolean) => {
      socket.destroy();
      done(up);
    };
    socket.once("connect", () => socket.write(HANDSHAKE));
    socket.on("data", (chunk) => {
      reply += chunk.length;
      if (reply >= 4) finish(true);
    });
    socket.once("end", () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

/**
 * Whether nothing holds a port: no Bolt server answers on it and it can be bound on 127.0.0.1.
 *
 * @param port (number): the port on 127.0.0.1.
 * @return (Promise<boolean>): true when the port is free.
 */
async function free(port: number): Promise<boolean> {
  if (await listening(port)) return false;
  return new Promise((done) => {
    const probe = createServer();
    probe.once("error", () => done(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
  });
}

/**
 * The next free port after a project's own, saved as the port its node uses.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the port another node holds.
 * @return (Promise<number | null>): the free port, or null when every port it tries is taken.
 */
export async function freePort(folder: string, port: number): Promise<number | null> {
  for (let step = 1; step <= PORT_TRIES; step += 1) {
    const candidate = PORT_MIN + ((port - PORT_MIN + step) % PORT_COUNT);
    if (await free(candidate)) {
      writeNode(folder, candidate);
      return candidate;
    }
  }
  return null;
}

/**
 * Create a lock file holding this process's pid and the time, unless another process holds it.
 *
 * @param path (string): the lock file.
 * @return (boolean): false when the file already exists.
 */
function claim(path: string): boolean {
  let opened: number;
  try {
    opened = openSync(path, "wx", 0o600);
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code !== "EEXIST") throw exc;
    return false;
  }
  writeSync(opened, JSON.stringify({ pid: process.pid, at: Math.floor(Date.now() / 1000) }));
  closeSync(opened);
  return true;
}

/**
 * Whether the holder of a start lock is gone: the lock is past its age limit, or on POSIX its pid is dead.
 *
 * @param path (string): the lock file.
 * @return (boolean): true when the lock may be taken over.
 */
function staleLock(path: string): boolean {
  let at: number;
  let pid: number;
  try {
    const lock = JSON.parse(readFileSync(path, "utf8")) as { at?: unknown; pid?: unknown };
    at = Number(lock.at);
    pid = Number(lock.pid);
  } catch {
    return true;
  }
  if (!Number.isFinite(at) || !Number.isFinite(pid)) return true;
  if (Date.now() / 1000 - at > LOCK_SECONDS) return true;
  if (process.platform === "win32") return false;
  try {
    process.kill(pid, 0);
  } catch (exc) {
    return (exc as NodeJS.ErrnoException).code === "ESRCH";
  }
  return false;
}

/**
 * Take the project's start lock, taking over a lock whose holder is gone.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (boolean): true when this process holds the lock.
 */
function takeLock(folder: string): boolean {
  const path = join(folder, "node.lock");
  if (claim(path)) return true;
  if (!staleLock(path)) return false;
  try {
    unlinkSync(path);
  } catch {}
  return claim(path);
}

function which(name: string): string | null {
  const suffixes = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      try {
        accessSync(join(dir, name + suffix), constants.X_OK);
        return join(dir, name + suffix);
      } catch {}
    }
  }
  return null;
}

/**
 * Start the project's node in the background with graph-node from PATH, else with Docker, and record it.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @param log (string): the file that takes the launcher's output.
 * @return (Promise<boolean>): false when neither graph-node nor docker is on PATH; throws StoreError when docker run fails.
 */
async function launch(folder: string, port: number, log: string): Promise<boolean> {
  const address = `127.0.0.1:${port}`;
  const env = {
    ...NODE_ENV,
    LOCAL_PATH: join(folder, "store"),
    GRAPH_DATA_CACHE_DIR: join(folder, "cache"),
    GRAPH_AUTH_TOKEN_FILE: join(folder, "auth-token"),
    GRAPH_BOLT_ADDR: address,
    GRAPH_ADVERTISED_BOLT_ADDR: address,
    GRAPH_HTTP_ADDR: "127.0.0.1:0",
    GRAPH_ADMIN_ADDR: "127.0.0.1:0",
  };
  const node = which("graph-node");
  const docker = which("docker");
  if (node === null && docker === null) return false;
  const out = openSync(log, "a");
  try {
    if (node !== null) {
      const started = spawn(node, [], { env: { ...process.env, ...env }, stdio: ["ignore", out, out], detached: true });
      started.unref();
      writeNode(folder, port, started.pid ?? null);
    } else {
      const run = spawn(docker!, startCommand(folder, port).slice(1), { stdio: ["ignore", out, "pipe"] });
      const errors: Buffer[] = [];
      run.stderr!.on("data", (chunk: Buffer) => errors.push(chunk));
      const status = await new Promise<number>((done) =>
        run.once("close", (code) => done(code ?? 1)).once("error", () => done(1)),
      );
      const stderr = Buffer.concat(errors);
      writeSync(out, stderr);
      const reason = pySplit(stderr.toString("utf8")).join(" ") || `exit status ${status}`;
      if (status !== 0 && !reason.includes(NAME_IN_USE)) {
        throw new StoreError(
          `docker could not start the HydraDB node for this project at bolt://${address}: ${reason}`,
          {
            code: "store_not_started",
            field: "store",
          },
        );
      }
      writeNode(folder, port, null, containerName(port));
    }
  } finally {
    closeSync(out);
  }
  return true;
}

/**
 * Find the project's node listening on its port, else, when allowed, start it and wait until it listens.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @param start (boolean): start a missing node with graph-node or Docker, as the start_local setting asks.
 * @return (Promise<void>): resolves once the node listens; throws StoreError with code store_not_started otherwise.
 */
export async function ensureNode(folder: string, port: number, start = false): Promise<void> {
  if (await listening(port)) return;
  const uri = `bolt://127.0.0.1:${port}`;
  const log = join(folder, "node.log");
  const command = startLine(folder, port);
  if (!start) {
    throw new StoreError(
      `no HydraDB node is running for this project at ${uri}; start it with: ${command}, or pass ` +
        `${settingHint("start_local")} to let SelfGraph start it with graph-node or docker`,
      { code: "store_not_started", field: "store" },
    );
  }
  const deadline = Date.now() + START_SECONDS * 1000;
  let held = takeLock(folder);
  while (!held && !(await listening(port)) && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 250));
    held = takeLock(folder);
  }
  if (held) {
    try {
      if (await listening(port)) return;
      if (!(await launch(folder, port, log))) {
        throw new StoreError(
          `no HydraDB node is running for this project at ${uri}, and neither graph-node nor docker is on PATH ` +
            `to start one; start it with: ${command}`,
          { code: "store_not_started", field: "store" },
        );
      }
      while (Date.now() < deadline) {
        if (await listening(port)) return;
        await new Promise((done) => setTimeout(done, 250));
      }
    } finally {
      unlinkSync(join(folder, "node.lock"));
    }
  }
  if (await listening(port)) return;
  throw new StoreError(
    `the HydraDB node for this project did not listen at ${uri} within ${START_SECONDS} seconds; see ${pyRepr(log)}`,
    { code: "store_not_started", field: "store" },
  );
}

export class LocalHydraDBStore extends HydraDBStore {
  readonly folder: string;
  port: number;
  readonly start: boolean;

  /**
   * A HydraDB store on this project's local node, which initialize finds, or starts when allowed.
   *
   * @param folder (string): the project's HydraDB folder, holding the token and the node's data.
   * @param database (string | null): the database, default "default".
   * @param start (boolean): start a missing node with graph-node or Docker.
   */
  constructor(folder: string, database: string | null = null, start = false) {
    const port = nodePort(folder);
    super(`bolt://127.0.0.1:${port}`, { auth: nodeToken(folder), database });
    this.folder = folder;
    this.port = port;
    this.start = start;
  }

  /**
   * The error for a node on this project's port that rejects its token, naming the node SelfGraph started.
   *
   * @param exc (unknown): the store_auth_failed error the node raised.
   * @return (StoreError): the store_not_started error to throw in its place.
   */
  private rejected(exc: unknown): StoreError {
    const saved = nodeRecord(this.folder);
    const pid = saved.port === this.port && typeof saved.pid === "number" ? saved.pid : null;
    const node = pid
      ? `a node SelfGraph started for this project is the graph-node process with pid ${pid}`
      : `a node SelfGraph started with docker is the container ${containerName(this.port)}`;
    return new StoreError(
      `the node at bolt://127.0.0.1:${this.port} rejected this project's token, so another project's ` +
        `HydraDB node or another Bolt service holds port ${this.port}; stop it (${node}), then start this ` +
        `project's node with: ${startLine(this.folder, this.port)}`,
      { cause: exc, code: "store_not_started", field: "store" },
    );
  }

  /**
   * Move to the next free port, record it, reconnect there, and start the node.
   *
   * @return (Promise<boolean>): false when every port it tries is taken.
   */
  private async move(): Promise<boolean> {
    const port = await freePort(this.folder, this.port);
    if (port === null) return false;
    await this.driver.close();
    const uri = `bolt://127.0.0.1:${port}`;
    this.port = port;
    this.uri = new SecretStr(uri);
    this.driver = hiddenDriver(this, uri, nodeToken(this.folder), {});
    await ensureNode(this.folder, port, true);
    return true;
  }

  /** Find or start the project's node, then check it as HydraDBStore does, and report a node that rejects the token. @return (Promise<void>): nothing. */
  override async initialize(): Promise<void> {
    await ensureNode(this.folder, this.port, this.start);
    try {
      await super.initialize();
      return;
    } catch (exc) {
      if (!(exc instanceof StoreError) || exc.code !== "store_auth_failed") throw exc;
      if (!this.start || !(await this.move())) throw this.rejected(exc);
    }
    try {
      await super.initialize();
    } catch (exc) {
      if (!(exc instanceof StoreError) || exc.code !== "store_auth_failed") throw exc;
      throw this.rejected(exc);
    }
  }
}
