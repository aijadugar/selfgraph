import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { constants as osConstants } from "node:os";
import { delimiter, join } from "node:path";
import { connect as connectTls } from "node:tls";
import { STORE_SQLITE_HINT, StoreError, settingHint, TransientError, ValidationError } from "../errors.js";
import { realTarget } from "../internal/filePath.js";
import { commandLine, pyRepr, pySplit, pyStrip } from "../internal/py.js";
import { SecretStr } from "../models.js";
import { handshakeLength, hiddenDriver } from "./bolt.js";
import { noReply } from "./cypherPrimitives.js";
import { HydraDBStore } from "./hydradb.js";

export const IMAGE = "ghcr.io/hydra-db/hydradb:0.6.0";
const START_SECONDS = 60;
/** The time limits, in seconds, of docker pull and of every other docker command; tests shorten them. */
export const DOCKER_LIMITS = { pull: 600, other: 120 };
/** The seconds after which an untouched node.lock is stale, and between a holder's touches; tests shorten them. */
export const LOCK_LIMITS = { stale: START_SECONDS + 10, refresh: 10 };
const POLL_MS = 250;
const INSPECT_SECONDS = 5;
const NOT_WRITABLE_MARKERS = [
  "notaleader",
  "forbiddenonreadonlydatabase",
  "no write service available",
  "databaseunavailable",
];
const PORT_MIN = 21000;
const PORT_COUNT = 9000;
const PORT_TRIES = 100;
const NAME_IN_USE = "is already in use";
const LEFTOVER_LEASE = "internal query execution error";
const HANDSHAKE = Buffer.from("6060b01700000405000000040000000000000000", "hex");
const NODE_ENV = {
  CLOUD_PROVIDER: "local",
  GRAPH_NODE_LOG: "warn",
  RUST_MIN_STACK: "33554432",
  GRAPH_GRACEFUL_SHUTDOWN_MS: "5000",
  GRAPH_WAL_FLUSH_INTERVAL_MS: "1",
};
const TLS = "tls";
const VOLUME = "volume";
const IMAGE_USER = "10001:10001";
const VOLUME_SCRIPT =
  'mkdir -p /vol/store /vol/cache && chown "$0" /vol/store /vol/cache && ' +
  "rm -f /vol/store/graph/data/namespaces/*/graphs/*/_writer_leases/*/*";
const CERT_ARGS = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "36500"];
const CERT_CONFIG =
  "[req]\ndistinguished_name = dn\nx509_extensions = ext\nprompt = no\n" +
  "[dn]\nCN = 127.0.0.1\n[ext]\nsubjectAltName = IP:127.0.0.1\n";
const CERT_SCRIPT =
  "[ -s /data/tls/node.crt ] || { t=$(mktemp -d /data/tls.XXXXXX) && " +
  `openssl ${CERT_ARGS.join(" ")} -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 ` +
  "-keyout $t/node.key -out $t/node.crt 2>/dev/null && mv -T $t /data/tls || rm -rf $t; }; exec graph-node";
const QUIET_TLS_ERRORS = ["ECONNRESET", "ECONNREFUSED", "EPIPE"];

type Relay = { port: number; close: () => void };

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
 * A whole-number field of the project's node.json, written as an integer as Python's json reads one, so 21000.0 or
 * true is no port in either SDK.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param key ("port" | "pid"): the field.
 * @return (number | null): the field, or null when node.json holds no integer there.
 */
function recordedInt(folder: string, key: "port" | "pid"): number | null {
  let text: string;
  let record: unknown;
  try {
    text = readFileSync(join(folder, "node.json"), "utf8");
    record = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof record !== "object" || record === null || Array.isArray(record)) return null;
  const saved = (record as Record<string, unknown>)[key];
  const written = [...text.matchAll(new RegExp(`"${key}"\\s*:\\s*(-?\\d+)\\s*[,}]`, "g"))].at(-1)?.[1];
  return typeof saved === "number" && Number.isSafeInteger(saved) && Number(written) === saved ? saved : null;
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
 * The port the project's node.json records, when it is one a project's node can use.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (number | null): the port from 21000 to 29999, or null when node.json holds none.
 */
function recordedPort(folder: string): number | null {
  const saved = recordedInt(folder, "port");
  return saved !== null && saved >= PORT_MIN && saved < PORT_MIN + PORT_COUNT ? saved : null;
}

/**
 * The Bolt port of a project's local HydraDB node: the one node.json holds, else derived from its real path.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (number): a port from 21000 to 29999.
 */
export function nodePort(folder: string): number {
  return (
    recordedPort(folder) ??
    PORT_MIN +
      (Number.parseInt(createHash("sha256").update(realTarget(folder)).digest("hex").slice(0, 8), 16) % PORT_COUNT)
  );
}

/**
 * The Docker volume that holds the store of a project whose node keeps it in a volume.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (string): the volume name.
 */
export function nodeVolume(folder: string): string {
  return `selfgraph-hydradb-${createHash("sha256").update(folder).digest("hex").slice(0, 16)}`;
}

const usesVolume = (folder: string): boolean => existsSync(join(folder, VOLUME));

/**
 * Name where the project's node keeps its store, for a message.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (string): the Docker volume, or the quoted store folder.
 */
function storePlace(folder: string): string {
  return usesVolume(folder) ? `the Docker volume ${nodeVolume(folder)}` : pyRepr(join(folder, "store"));
}

/**
 * Record that the project's node keeps its store in a Docker volume, refusing when the folder already holds one.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (void): nothing; throws ValidationError when the project's store is already in the folder.
 */
function chooseVolume(folder: string): void {
  if (usesVolume(folder)) return;
  const store = join(folder, "store");
  if (existsSync(store) && readdirSync(store).length) {
    throw new ValidationError(
      `start_local volume keeps a new store in a Docker volume, but this project's HydraDB store is already in ` +
        `${pyRepr(store)}; leave start_local on without volume to keep using it, or export a snapshot, move that ` +
        "folder away, and import the snapshot with start_local volume",
      { code: "invalid_setting", field: "start_local" },
    );
  }
  writeFileSync(join(folder, VOLUME), `${nodeVolume(folder)}\n`);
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
  return readToken(folder);
}

/**
 * Read the project's node token, creating nothing.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (string): the token the node checks.
 */
function readToken(folder: string): string {
  return pyStrip(readFileSync(join(folder, "auth-token"), "utf8"));
}

/**
 * The Docker command that starts the project's node with its token in the project's folder, and its data there too
 * unless the project keeps its store in a Docker volume.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @return (string[]): the command and its arguments.
 */
export function startCommand(folder: string, port: number): string[] {
  const user = process.getuid && process.getgid ? ["--user", `${process.getuid()}:${process.getgid()}`] : [];
  const env: Record<string, string> = {
    ...NODE_ENV,
    LOCAL_PATH: "/data/store",
    GRAPH_DATA_CACHE_DIR: "/data/cache",
    GRAPH_AUTH_TOKEN_FILE: "/data/auth-token",
    GRAPH_TLS_CERTIFICATE: "/data/tls/node.crt",
    GRAPH_TLS_PRIVATE_KEY: "/data/tls/node.key",
  };
  const src = `src=${folder}`;
  const mount = `type=bind,${/[",\r\n]/.test(src) ? `"${src.replaceAll('"', '""')}"` : src},dst=/data`;
  const ports = ["-p", `127.0.0.1:${port}:7687`, "--mount", mount];
  if (usesVolume(folder)) {
    Object.assign(env, { LOCAL_PATH: "/vol/store", GRAPH_DATA_CACHE_DIR: "/vol/cache" });
    ports.push("--mount", `type=volume,src=${nodeVolume(folder)},dst=/vol`);
  }
  const flags = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  const name = ["--name", containerName(port)];
  return [
    "docker",
    "run",
    "-d",
    "--rm",
    ...name,
    ...user,
    ...ports,
    ...flags,
    "--entrypoint",
    "sh",
    IMAGE,
    "-c",
    CERT_SCRIPT,
  ];
}

/**
 * The Docker command that starts the project's node, quoted for this system's shell.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @return (string): the command line.
 */
export function startLine(folder: string, port: number): string {
  return commandLine(startCommand(folder, port));
}

/**
 * The path of the TLS certificate the project's node presents, which the client trusts and nothing else.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (string): the certificate's path; the file exists once the node has started once.
 */
export function nodeCert(folder: string): string {
  return join(folder, TLS, "node.crt");
}

/**
 * Make the project's TLS key and certificate with openssl, in one rename so no reader sees half of them.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param openssl (string): the openssl executable.
 * @return (void): nothing; throws StoreError with code store_not_started when openssl fails.
 */
function makeCert(folder: string, openssl: string): void {
  const draft = mkdtempSync(join(folder, `${TLS}.`));
  try {
    const config = join(draft, "req.cnf");
    writeFileSync(config, CERT_CONFIG);
    const keys = ["-config", config, "-keyout", join(draft, "node.key"), "-out", join(draft, "node.crt")];
    const done = spawnSync(openssl, [...CERT_ARGS, ...keys], { stdio: ["ignore", "pipe", "pipe"] });
    if (done.status !== 0) {
      const reason = pySplit(done.stderr?.toString("utf8") ?? "").join(" ") || `exit status ${done.status ?? 1}`;
      throw new StoreError(`openssl could not make the TLS certificate of this project's HydraDB node: ${reason}`, {
        code: "store_not_started",
        field: "store",
      });
    }
    chmodSync(join(draft, "node.key"), 0o600);
    unlinkSync(config);
    try {
      renameSync(draft, join(folder, TLS));
    } catch {}
  } finally {
    rmSync(draft, { recursive: true, force: true });
  }
}

/**
 * Whether this project's node answers on the port: it proves the project's TLS certificate, then Bolt. No Bolt
 * message, and so never the token, goes to a server before it proves the certificate.
 *
 * @param port (number): the port on 127.0.0.1.
 * @param folder (string): the project's HydraDB folder, holding the certificate.
 * @return (Promise<boolean>): true once the node replies with its Bolt version, false while nothing completes a TLS
 *   handshake; throws StoreError with code store_not_started when a server answers without the certificate.
 */
export async function listening(port: number, folder: string): Promise<boolean> {
  const cert = nodeCert(folder);
  const known = existsSync(cert);
  const answer = await new Promise<boolean | null>((done) => {
    const socket = connectTls({
      host: "127.0.0.1",
      port,
      timeout: 1000,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      ...(known ? { ca: readFileSync(cert) } : {}),
    });
    let reply = 0;
    const finish = (up: boolean | null) => {
      socket.destroy();
      done(up);
    };
    socket.once("secureConnect", () => (known ? socket.write(HANDSHAKE) : finish(null)));
    socket.on("data", (chunk) => {
      reply += chunk.length;
      if (reply >= 4) finish(true);
    });
    socket.once("end", () => finish(false));
    socket.once("error", (exc: NodeJS.ErrnoException) =>
      finish(QUIET_TLS_ERRORS.includes(exc.code ?? "") ? false : null),
    );
    socket.once("timeout", () => finish(false));
  });
  if (answer !== null) return answer;
  throw notThisNode(port);
}

/**
 * The error for a server on the project's port that does not prove the project's TLS certificate.
 *
 * @param port (number): the port on 127.0.0.1.
 * @return (StoreError): the store_not_started error.
 */
function notThisNode(port: number): StoreError {
  return new StoreError(
    `a server on bolt://127.0.0.1:${port} did not prove with this project's TLS certificate that it is this ` +
      `project's HydraDB node, so SelfGraph did not send it the project's token; another project's node or another ` +
      `service holds port ${port}: stop it (a node SelfGraph started with docker is the container ` +
      `${containerName(port)}), then retry`,
    { code: "store_not_started", field: "store" },
  );
}

/**
 * Whether this project's node answers on the port.
 *
 * @param port (number): the port on 127.0.0.1.
 * @param folder (string): the project's HydraDB folder, holding the certificate.
 * @return (Promise<boolean | null>): true when the node answers, false when nothing completes a TLS handshake,
 *   null when another server holds the port.
 */
function answers(port: number, folder: string): Promise<boolean | null> {
  return listening(port, folder).catch(() => null);
}

/**
 * Relay plain Bolt from this process to the node over TLS that checks the project's certificate. The relay sends
 * the node's handshake reply in one piece, because neo4j-driver reads it from one read and TLS splits it.
 *
 * @param port (number): the node's port on 127.0.0.1.
 * @param folder (string): the project's HydraDB folder, holding the certificate.
 * @return (Promise<Relay>): the relay's port on 127.0.0.1, and close, which drops its connections and stops it.
 */
async function openRelay(port: number, folder: string): Promise<Relay> {
  const ca = readFileSync(nodeCert(folder));
  const peers = new Set<Socket>();
  const server = createServer((client) => {
    const node = connectTls({ host: "127.0.0.1", port, ca, rejectUnauthorized: true, minVersion: "TLSv1.2" });
    let reply: Buffer | null = Buffer.alloc(0);
    for (const socket of [client, node]) {
      peers.add(socket);
      socket.once("close", () => {
        peers.delete(socket);
        client.destroy();
        node.destroy();
      });
      socket.on("error", () => {});
    }
    const forward = (chunk: Buffer) => {
      if (!client.write(chunk)) {
        node.pause();
        client.once("drain", () => node.resume());
      }
    };
    node.on("data", (chunk: Buffer) => {
      if (reply === null) return forward(chunk);
      reply = Buffer.concat([reply, chunk]);
      if (handshakeLength(reply) === null) return;
      forward(reply);
      reply = null;
    });
    client.pipe(node);
  });
  await new Promise<void>((done, fail) => server.once("error", fail).listen(0, "127.0.0.1", done));
  server.unref();
  return {
    port: (server.address() as { port: number }).port,
    close: () => {
      server.close();
      for (const socket of peers) socket.destroy();
    },
  };
}

/**
 * Whether nothing holds a port: no server answers on it and it can be bound on 127.0.0.1.
 *
 * @param port (number): the port on 127.0.0.1.
 * @param folder (string): the project's HydraDB folder, holding the certificate.
 * @return (Promise<boolean>): true when the port is free.
 */
async function free(port: number, folder: string): Promise<boolean> {
  if ((await answers(port, folder)) !== false) return false;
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
    if (await free(candidate, folder)) {
      writeNode(folder, candidate);
      return candidate;
    }
  }
  return null;
}

/**
 * The text a start lock holds, or null when it cannot be read.
 *
 * @param path (string): the lock file.
 * @return (string | null): the text, or null when the file is missing or unreadable.
 */
function readLock(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * Take the lock by linking a fully written file into place, unless another process holds it.
 *
 * The text goes to a draft file first, so no process ever reads a lock that is still being written.
 *
 * @param path (string): the lock file.
 * @return (string | null): the text this process wrote, or null when the lock is already held.
 */
function claim(path: string): string | null {
  const mine = JSON.stringify({ pid: process.pid, at: Math.floor(Date.now() / 1000) });
  const draft = `${path}.${randomBytes(8).toString("hex")}`;
  writeFileSync(draft, mine, { mode: 0o600, flag: "wx" });
  try {
    linkSync(draft, path);
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code !== "EEXIST") throw exc;
    return null;
  } finally {
    unlinkSync(draft);
  }
  return mine;
}

/**
 * Whether a lock file's mtime is past the lock age limit.
 *
 * @param path (string): the lock file.
 * @return (boolean): true when the file is older than the limit.
 */
function aged(path: string): boolean {
  try {
    return Date.now() / 1000 - statSync(path).mtimeMs / 1000 > LOCK_LIMITS.stale;
  } catch {
    return false;
  }
}

/**
 * Whether the holder of a start lock is gone: its holder stopped keeping it fresh, or on POSIX its pid is dead.
 *
 * A holder touches the lock every LOCK_LIMITS.refresh seconds, so only a lock no holder touched for LOCK_LIMITS.stale
 * seconds is past its age limit, however long the holder's start takes. A lock that cannot be read or parsed is
 * stale only once it is past the age limit, so a lock another process has yet to finish writing is never taken over.
 *
 * @param path (string): the lock file.
 * @return (boolean): true when the lock may be taken over.
 */
function staleLock(path: string): boolean {
  const text = readLock(path);
  if (text === null) return false;
  if (aged(path)) return true;
  let pid: number;
  try {
    pid = Number((JSON.parse(text) as { pid?: unknown }).pid);
  } catch {
    return false;
  }
  if (!Number.isFinite(pid) || process.platform === "win32") return false;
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
 * A takeover moves the lock it judged stale aside, checks that the moved file is still the one it
 * judged, and claims only then; a lock another process replaced in between goes back and stays held.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (string | null): the text this process holds, or null while another process holds the lock.
 */
function takeLock(folder: string): string | null {
  const path = join(folder, "node.lock");
  const mine = claim(path);
  if (mine !== null) return mine;
  const judged = readLock(path);
  if (judged === null || !staleLock(path)) return null;
  const tomb = `${path}.${randomBytes(8).toString("hex")}.stale`;
  try {
    renameSync(path, tomb);
  } catch {
    return null;
  }
  try {
    if (readLock(tomb) !== judged) {
      try {
        linkSync(tomb, path);
      } catch {}
      return null;
    }
  } finally {
    try {
      unlinkSync(tomb);
    } catch {}
  }
  return claim(path);
}

/**
 * Touch the project's start lock every LOCK_LIMITS.refresh seconds while it holds this process's text.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param mine (string): the text this process wrote when it took the lock.
 * @return (() => void): stops the touching.
 */
function keepLock(folder: string, mine: string): () => void {
  const path = join(folder, "node.lock");
  const timer = setInterval(() => {
    if (readLock(path) !== mine) return;
    try {
      const now = new Date();
      utimesSync(path, now, now);
    } catch {}
  }, LOCK_LIMITS.refresh * 1000);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Remove the project's start lock while it still holds this process's own text, never throwing.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param mine (string): the text this process wrote when it took the lock.
 * @return (void): nothing.
 */
function releaseLock(folder: string, mine: string): void {
  const path = join(folder, "node.lock");
  if (readLock(path) !== mine) return;
  try {
    unlinkSync(path);
  } catch {}
}

/**
 * The entries of a directory as paths, none when it cannot be read.
 *
 * @param dir (string): the directory.
 * @return (string[]): the paths of its entries.
 */
function children(dir: string): string[] {
  try {
    return readdirSync(dir).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/**
 * Delete the write leases a node stopped without a clean shutdown left, which a new node cannot take over.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (void): nothing.
 */
function clearLeases(folder: string): void {
  let paths = [join(folder, "store", "graph", "data", "namespaces")];
  for (const step of ["*", "graphs", "*", "_writer_leases", "*", "*"]) {
    paths = paths.flatMap((path) => (step === "*" ? children(path) : [join(path, step)]));
  }
  for (const path of paths) {
    try {
      unlinkSync(path);
    } catch {}
  }
}

/**
 * Find an executable in the non-empty PATH entries only, so an empty entry (a trailing colon) never picks a file
 * from the working folder, such as a cloned repo's own `./docker`.
 *
 * @param name (string): the command, such as docker.
 * @return (string | null): the path of the first executable file with that name, or null when no entry holds one.
 */
function which(name: string): string | null {
  const suffixes = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      const path = join(dir, name + suffix);
      try {
        accessSync(path, constants.X_OK);
        if (statSync(path).isFile()) return path;
      } catch {}
    }
  }
  return null;
}

/**
 * Whether docker, or graph-node with openssl for its certificate, is on PATH to start the local node.
 *
 * @return (boolean): true when either is found.
 */
export function canStartNode(): boolean {
  return (which("graph-node") !== null && which("openssl") !== null) || which("docker") !== null;
}

/**
 * Run one docker command with a time limit, its stderr going to the log.
 *
 * @param args (string[]): the command and its arguments.
 * @param out (number | "ignore"): the open log, or "ignore", that takes the command's stdout.
 * @param seconds (number): the time limit.
 * @param address (string): the node's Bolt address, for the message.
 * @param check (boolean): throw StoreError when the command fails.
 * @return (Promise<number>): the exit status; throws StoreError with code store_not_started when the time limit
 * passes, or when check is set and the command fails.
 */
async function runDocker(args: string[], out: number | "ignore", seconds: number, address: string, check = true) {
  const child = spawn(args[0]!, args.slice(1), { stdio: ["ignore", out, "pipe"] });
  const errors: Buffer[] = [];
  child.stderr!.on("data", (chunk: Buffer) => errors.push(chunk));
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    child.kill();
  }, seconds * 1000);
  const status = await new Promise<number>((done) =>
    child.once("close", (code) => done(code ?? 1)).once("error", () => done(1)),
  );
  clearTimeout(timer);
  if (late) {
    throw new StoreError(
      `\`docker ${args[1]}\` did not finish within ${seconds} seconds, so the HydraDB node for this project at ` +
        `bolt://${address} did not start; check that Docker runs and can reach ghcr.io, then retry`,
      { code: "store_not_started", field: "store" },
    );
  }
  const stderr = Buffer.concat(errors);
  if (out !== "ignore") writeSync(out, stderr);
  if (check && status !== 0) {
    const reason = pySplit(stderr.toString("utf8")).join(" ") || `exit status ${status}`;
    throw new StoreError(`docker could not start the HydraDB node for this project at bolt://${address}: ${reason}`, {
      code: "store_not_started",
      field: "store",
    });
  }
  return status;
}

/**
 * Start the project's node with Docker, pulling a missing image first, and record its container; a container name
 * another process already took means that process started the node.
 *
 * @param docker (string): the docker executable.
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @param out (number): the open log that takes docker's output.
 * @return (Promise<void>): resolves once docker started the container; throws StoreError when docker fails or times
 *   out.
 */
async function runContainer(docker: string, folder: string, port: number, out: number): Promise<void> {
  const address = `127.0.0.1:${port}`;
  if (await runDocker([docker, "image", "inspect", IMAGE], "ignore", DOCKER_LIMITS.other, address, false)) {
    process.stderr.write("selfgraph: pulling HydraDB image (~180 MB), first run only\n");
    await runDocker([docker, "pull", IMAGE], out, DOCKER_LIMITS.pull, address);
  }
  if (usesVolume(folder)) {
    const owner = process.getuid && process.getgid ? `${process.getuid()}:${process.getgid()}` : IMAGE_USER;
    const mount = `type=volume,src=${nodeVolume(folder)},dst=/vol`;
    const prepare = ["run", "--rm", "--user", "0:0", "--mount", mount, "--entrypoint", "sh", IMAGE];
    await runDocker([docker, ...prepare, "-c", VOLUME_SCRIPT, owner], out, DOCKER_LIMITS.other, address);
  }
  try {
    await runDocker([docker, ...startCommand(folder, port).slice(1)], out, DOCKER_LIMITS.other, address);
  } catch (exc) {
    if (!(exc instanceof StoreError) || !exc.message.includes(NAME_IN_USE)) throw exc;
  }
  writeNode(folder, port, null, containerName(port));
}

/**
 * Why the node's container stopped before it listened, or null while it runs; docker run --rm removes it on exit.
 *
 * @param docker (string): the docker executable.
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @return (Promise<string | null>): the store_not_started message, or null while the container runs or docker does not answer.
 */
async function containerExit(docker: string, folder: string, port: number): Promise<string | null> {
  const name = containerName(port);
  const args = ["container", "inspect", "--format", "{{.State.Running}}", name];
  const child = spawn(docker, args, { stdio: ["ignore", "pipe", "ignore"] });
  const output: Buffer[] = [];
  child.stdout!.on("data", (chunk: Buffer) => output.push(chunk));
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    child.kill();
  }, INSPECT_SECONDS * 1000);
  await new Promise<void>((done) => child.once("close", () => done()).once("error", () => done()));
  clearTimeout(timer);
  if (late || pyStrip(Buffer.concat(output).toString("utf8")) === "true") return null;
  const foreground = commandLine(startCommand(folder, port).filter((part) => part !== "-d"));
  return (
    `the docker container ${name} exited before the HydraDB node for this project listened at ` +
    `bolt://127.0.0.1:${port}, and docker removed it with its output; run it in the foreground to see why: ` +
    foreground
  );
}

/**
 * Start the project's node in the background with graph-node from PATH, else with Docker, and record it.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @param log (string): the file that takes the launcher's output.
 * @return (Promise<(() => Promise<string | null>) | null>): a check that returns why the started node stopped, or null
 * while it runs; null when neither graph-node nor docker is on PATH. Throws StoreError when docker fails or times out.
 */
async function launch(folder: string, port: number, log: string): Promise<(() => Promise<string | null>) | null> {
  const address = `127.0.0.1:${port}`;
  const env = {
    ...NODE_ENV,
    LOCAL_PATH: join(folder, "store"),
    GRAPH_DATA_CACHE_DIR: join(folder, "cache"),
    GRAPH_AUTH_TOKEN_FILE: join(folder, "auth-token"),
    GRAPH_TLS_CERTIFICATE: nodeCert(folder),
    GRAPH_TLS_PRIVATE_KEY: join(folder, TLS, "node.key"),
    GRAPH_BOLT_ADDR: address,
    GRAPH_ADVERTISED_BOLT_ADDR: address,
    GRAPH_HTTP_ADDR: "127.0.0.1:0",
    GRAPH_ADMIN_ADDR: "127.0.0.1:0",
  };
  let node = which("graph-node");
  const docker = which("docker");
  const openssl = which("openssl");
  const volume = usesVolume(folder);
  if (volume) {
    if (docker === null) {
      throw new StoreError(
        `this project's HydraDB node keeps its store in the Docker volume ${nodeVolume(folder)}, so it needs ` +
          `docker on PATH to start at bolt://${address}; install Docker and retry`,
        { code: "store_not_started", field: "store" },
      );
    }
    node = null;
  }
  if (node !== null && openssl === null && !existsSync(nodeCert(folder))) {
    if (docker === null) {
      throw new StoreError(
        "graph-node needs openssl on PATH to make the TLS certificate of this project's HydraDB node at " +
          `bolt://${address}; install OpenSSL, or Docker, and retry`,
        { code: "store_not_started", field: "store" },
      );
    }
    node = null;
  }
  if (node === null && docker === null) return null;
  process.stderr.write(
    `selfgraph: starting this project's HydraDB node with ${node !== null ? "graph-node" : "docker"} at bolt://${address}\n`,
  );
  const out = openSync(log, "a");
  let gone: () => Promise<string | null>;
  try {
    if (node !== null) {
      if (openssl !== null && !existsSync(nodeCert(folder))) makeCert(folder, openssl);
      const started = spawn(node, [], { env: { ...process.env, ...env }, stdio: ["ignore", out, out], detached: true });
      started.unref();
      writeNode(folder, port, started.pid ?? null);
      let status: number | null = null;
      started.once("exit", (code, signal) => {
        status = code ?? -(signal === null ? 1 : osConstants.signals[signal]);
      });
      gone = async () =>
        status === null
          ? null
          : `graph-node exited with status ${status} before the HydraDB node for this project listened at ` +
            `bolt://127.0.0.1:${port}; see ${pyRepr(log)}`;
    } else {
      await runContainer(docker!, folder, port, out);
      gone = () => containerExit(docker!, folder, port);
    }
  } finally {
    closeSync(out);
  }
  return gone;
}

/**
 * Whether a write probe failure looks like a node still coming up rather than a real error.
 *
 * @param exc (StoreError): the failure the probe raised.
 * @return (boolean): true while the node plausibly still starts accepting writes.
 */
function startingUp(exc: StoreError): boolean {
  if (exc instanceof TransientError || exc.code === "store_unreachable") return true;
  const texts = [exc.message.toLowerCase()];
  const cause = exc.cause;
  if (cause instanceof Error) texts.push(cause.message.toLowerCase());
  if (typeof cause === "object" && cause !== null && "code" in cause && cause.code != null) {
    texts.push(String(cause.code).toLowerCase());
  }
  return texts.some((text) => NOT_WRITABLE_MARKERS.some((marker) => text.includes(marker)));
}

/**
 * The error for a node that did not listen on its port in time.
 *
 * @param port (number): the node's Bolt port.
 * @param log (string): the node's log file.
 * @return (StoreError): the store_not_started error.
 */
function notListening(port: number, log: string): StoreError {
  return new StoreError(
    `the HydraDB node for this project did not listen at bolt://127.0.0.1:${port} within ${START_SECONDS} ` +
      `seconds; see ${pyRepr(log)}`,
    { code: "store_not_started", field: "store" },
  );
}

const pause = () => new Promise((done) => setTimeout(done, POLL_MS));

/**
 * Start the project's node while this process holds node.lock: on the port node.json records, else on the given
 * one, moved to the next free port when another server holds it, then wait until it listens.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param given (number): the port the caller looked on.
 * @return (Promise<[boolean, number]>): whether this call started the node, and the port it listens on.
 */
async function startHeld(folder: string, given: number): Promise<[boolean, number]> {
  const log = join(folder, "node.log");
  let port = recordedPort(folder) ?? given;
  const answer = await answers(port, folder);
  if (answer) return [false, port];
  if (answer === null) {
    const moved = await freePort(folder, port);
    if (moved === null) throw notThisNode(port);
    port = moved;
  }
  clearLeases(folder);
  const gone = await launch(folder, port, log);
  if (gone === null) {
    throw new StoreError(
      `no HydraDB node is running for this project at bolt://127.0.0.1:${port}, and neither graph-node nor docker ` +
        "is on PATH to start one (the PATH this process started with, which an agent may set shorter than your " +
        "shell's); if one is installed, add its folder to that PATH, else install Docker " +
        `(https://docs.docker.com/get-docker/) and retry, or use a SQLite file instead: ${STORE_SQLITE_HINT}`,
      { code: "store_not_started", field: "store" },
    );
  }
  const deadline = Date.now() + START_SECONDS * 1000;
  while (Date.now() < deadline) {
    if (await listening(port, folder)) return [true, port];
    const stopped = await gone();
    if (stopped !== null) throw new StoreError(stopped, { code: "store_not_started", field: "store" });
    await pause();
  }
  throw notListening(port, log);
}

/**
 * Find the project's node listening on its port, else, when allowed, start it and wait until it listens.
 *
 * Under the project's node.lock it reads the port node.json records, which another process may have moved the node
 * to, moves the node to the next free port, recorded in node.json, when another server holds its port, and deletes
 * leftover write leases before it starts the node. Waiting for the lock and waiting for the started node to listen
 * each have START_SECONDS.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @param start (boolean): start a missing node with graph-node or Docker, as the start_local setting asks.
 * @return (Promise<[boolean, number]>): whether this call started the node, and the port the node listens on;
 *   throws StoreError with code store_not_started when no node can be found or started.
 */
export async function ensureNode(folder: string, port: number, start = false): Promise<[boolean, number]> {
  const log = join(folder, "node.log");
  if (!start) {
    if (await listening(port, folder)) return [false, port];
    const held = takeLock(folder);
    if (held !== null) {
      try {
        if (await listening(port, folder)) return [false, port];
        clearLeases(folder);
      } finally {
        releaseLock(folder, held);
      }
    }
    throw new StoreError(
      `no HydraDB node is running for this project at bolt://127.0.0.1:${port} and start_local is off; start it ` +
        `with: ${startLine(folder, port)}, or turn on ${settingHint("start_local")} to let SelfGraph start it ` +
        "with graph-node or docker",
      { code: "store_not_started", field: "store" },
    );
  }
  if (await answers(port, folder)) return [false, port];
  const deadline = Date.now() + START_SECONDS * 1000;
  let held = takeLock(folder);
  while (held === null) {
    port = recordedPort(folder) ?? port;
    if (await answers(port, folder)) return [false, port];
    if (Date.now() >= deadline) throw notListening(port, log);
    await pause();
    held = takeLock(folder);
  }
  const stop = keepLock(folder, held);
  try {
    return await startHeld(folder, port);
  } finally {
    stop();
    releaseLock(folder, held);
  }
}

export class LocalHydraDBStore extends HydraDBStore {
  readonly folder: string;
  port: number;
  readonly start: boolean;
  private relay: Promise<Relay> | null = null;

  /**
   * A HydraDB store on this project's local node, which initialize finds, or starts when allowed.
   *
   * @param folder (string): the project's HydraDB folder, holding the token and the node's data.
   * @param database (string | null): the database, default "default".
   * @param start (boolean | "volume"): start a missing node with graph-node or Docker, or "volume" to start it with
   *   Docker and keep a new store in a Docker volume.
   * @param tenant (string | null): the HydraDB tenant that scopes the database, or null for none.
   * @param sub_tenant (string | null): the sub-tenant within the tenant, or null for none.
   * @param setup (boolean): create the folder's missing parts; false only reads a folder that has its token.
   */
  constructor(
    folder: string,
    database: string | null = null,
    start: boolean | "volume" = false,
    tenant: string | null = null,
    sub_tenant: string | null = null,
    setup = true,
  ) {
    const port = nodePort(folder);
    const auth = setup || !existsSync(join(folder, "auth-token")) ? nodeToken(folder) : readToken(folder);
    if (start === "volume") chooseVolume(folder);
    super(`bolt://127.0.0.1:${port}`, {
      auth,
      database,
      tenant,
      sub_tenant,
      encrypted: "ENCRYPTION_ON",
      trust: "TRUST_CUSTOM_CA_SIGNED_CERTIFICATES",
      trustedCertificates: [nodeCert(folder)],
    });
    this.folder = folder;
    this.port = port;
    this.start = start !== false;
  }

  /**
   * Name the node's log and the docker command that shows a container's log, for the read timeout message.
   *
   * @return (string): the text.
   */
  protected override logHelp(): string {
    return (
      ` (this project's node logs to ${pyRepr(join(this.folder, "node.log"))}, and a node SelfGraph started with ` +
      `docker shows its log with: docker logs ${containerName(this.port)})`
    );
  }

  /**
   * Wait before retrying a lease failure while the node recovers, up to START_SECONDS from the first failure.
   *
   * @param exc (unknown): the lease failure.
   * @param since (number): the monotonic time in milliseconds of this write's first lease failure.
   * @return (Promise<void>): resolves after a poll interval; throws exc when the node is not starting or sent no reply, or a
   *   retryable TransientError once the node has not taken the lease for START_SECONDS.
   */
  protected override async waitForStart(exc: unknown, since: number): Promise<void> {
    if (!(exc instanceof StoreError) || noReply(exc) || !startingUp(exc)) throw exc;
    if (performance.now() - since >= START_SECONDS * 1000) {
      throw new TransientError(
        `the local HydraDB node for this project at bolt://127.0.0.1:${this.port} is still recovering after ` +
          `an unclean stop and did not accept its write lease within ${START_SECONDS} seconds; retry the write`,
        { cause: exc, code: "connection_lost" },
      );
    }
    await new Promise((done) => setTimeout(done, POLL_MS));
  }

  /**
   * Find or start the project's node, check it as HydraDBStore does, and wait until it accepts writes.
   *
   * @return (Promise<void>): resolves once the node accepts writes; throws StoreError when no node is found or
   *   started, another node holds the port, or the node does not accept writes within START_SECONDS.
   */
  override async initialize(): Promise<void> {
    const started = await this.ensure();
    const uri = `bolt://127.0.0.1:${this.port}`;
    const log = join(this.folder, "node.log");
    this.relay ??= this.useRelay();
    await this.relay;
    const deadline = Date.now() + START_SECONDS * 1000;
    const waitForWrites = started || this.start;
    let initialized = false;
    for (;;) {
      try {
        if (!initialized) {
          await super.initialize();
          initialized = true;
        }
        if (!waitForWrites) return;
        await this.probeWrite();
        return;
      } catch (exc) {
        if (!(exc instanceof StoreError)) throw exc;
        if (exc.code === "store_auth_failed") throw this.rejected(exc);
        if (initialized && exc.message.toLowerCase().includes(LEFTOVER_LEASE)) {
          throw new StoreError(
            `the HydraDB node for this project at ${uri} answers but fails every write with an internal error; ` +
              `${pyRepr(log)} names the cause, most often a write lease that a node stopped without a clean ` +
              `shutdown left in ${storePlace(this.folder)}; for that, stop the node (a node SelfGraph ` +
              `started with docker stops with: docker stop selfgraph-hydradb-${this.port}), and SelfGraph deletes ` +
              "the lease and starts it again on the next call",
            { cause: exc, code: "store_not_started", field: "store" },
          );
        }
        if (!waitForWrites || !startingUp(exc)) throw exc;
        if (Date.now() >= deadline) {
          throw this.notReady(exc);
        }
        await new Promise((done) => setTimeout(done, POLL_MS));
      }
    }
  }

  /**
   * The error for a node that listens but is not ready within START_SECONDS.
   *
   * @param exc (StoreError): the last failure.
   * @return (StoreError): exc when the node sent no reply, which names its log, else a store_not_started error.
   */
  private notReady(exc: StoreError): StoreError {
    if (noReply(exc)) return exc;
    return new StoreError(
      `the HydraDB node for this project at bolt://127.0.0.1:${this.port} did not accept writes within ` +
        `${START_SECONDS} seconds; see ${pyRepr(join(this.folder, "node.log"))}`,
      { cause: exc, code: "store_not_started", field: "store" },
    );
  }

  /**
   * The error for a node on this project's port that rejects its token, naming the node SelfGraph started.
   *
   * @param exc (unknown): the store_auth_failed error the node raised.
   * @return (StoreError): the store_not_started error to throw in its place.
   */
  private rejected(exc: unknown): StoreError {
    const pid = recordedInt(this.folder, "port") === this.port ? recordedInt(this.folder, "pid") : null;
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
   * Find or start the project's node, and point the store at the port it listens on, dropping a relay to another.
   *
   * @return (Promise<boolean>): whether this call started the node.
   */
  private async ensure(): Promise<boolean> {
    const [started, port] = await ensureNode(this.folder, this.port, this.start);
    if (port === this.port) return started;
    const relay = this.relay;
    this.relay = null;
    (await relay?.catch(() => null))?.close();
    this.port = port;
    this.uri = new SecretStr(`bolt://127.0.0.1:${port}`);
    return started;
  }

  /**
   * Open the relay and move the driver onto it, once for every initialize call.
   *
   * @return (Promise<Relay>): the relay; on failure the next initialize tries again.
   */
  private async useRelay(): Promise<Relay> {
    try {
      const relay = await openRelay(this.port, this.folder);
      const direct = this.driver;
      this.driver = hiddenDriver(this, `bolt://127.0.0.1:${relay.port}`, readToken(this.folder), {});
      await direct.close();
      return relay;
    } catch (exc) {
      this.relay = null;
      throw exc;
    }
  }

  override async close(): Promise<void> {
    const relay = this.relay;
    this.relay = null;
    try {
      await super.close();
    } finally {
      (await relay?.catch(() => null))?.close();
    }
  }
}
