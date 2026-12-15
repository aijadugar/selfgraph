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
<<<<<<< HEAD
  rmSync,
=======
>>>>>>> 8cfe045d9 (Serialize local HydraDB node starts with a per-project lock)
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { delimiter, join } from "node:path";
import { connect as connectTls } from "node:tls";
import { STORE_SQLITE_HINT, StoreError, settingHint, TransientError, ValidationError } from "../errors.js";
import { pyRepr, pySplit, pyStrip, shellQuote } from "../internal/py.js";
import { hiddenDriver } from "./bolt.js";
import { HydraDBStore } from "./hydradb.js";

export const IMAGE = "ghcr.io/hydra-db/hydradb:0.6.0";
const START_SECONDS = 60;
/** The time limits, in seconds, of docker pull and of every other docker command; tests shorten them. */
export const DOCKER_LIMITS = { pull: 600, other: 120 };
const POLL_MS = 250;
const NOT_WRITABLE_MARKERS = [
  "notaleader",
  "forbiddenonreadonlydatabase",
  "no write service available",
  "databaseunavailable",
];
<<<<<<< HEAD
const LEFTOVER_LEASE = "internal query execution error";
=======
const LOCK_SECONDS = START_SECONDS + 10;
const NAME_IN_USE = "is already in use";
>>>>>>> 8cfe045d9 (Serialize local HydraDB node starts with a per-project lock)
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
 * The Bolt port of a project's local HydraDB node, derived from its folder so both SDKs find the same node.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (number): a port from 21000 to 29999.
 */
export function nodePort(folder: string): number {
  return 21000 + (Number.parseInt(createHash("sha256").update(folder).digest("hex").slice(0, 8), 16) % 9000);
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
  return pyStrip(readFileSync(path, "utf8"));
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
  const mount = `type=bind,"src=${folder.replaceAll('"', '""')}",dst=/data`;
  const ports = ["-p", `127.0.0.1:${port}:7687`, "--mount", mount];
  if (usesVolume(folder)) {
    Object.assign(env, { LOCAL_PATH: "/vol/store", GRAPH_DATA_CACHE_DIR: "/vol/cache" });
    ports.push("--mount", `type=volume,src=${nodeVolume(folder)},dst=/vol`);
  }
  const flags = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  const name = ["--name", `selfgraph-hydradb-${port}`];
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
async function listening(port: number, folder: string): Promise<boolean> {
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
  throw new StoreError(
    `a server on bolt://127.0.0.1:${port} did not prove with this project's TLS certificate that it is this ` +
      `project's HydraDB node, so SelfGraph did not send it the project's token; another project's node or another ` +
      `service holds port ${port}: stop it (a node SelfGraph started with docker is the container ` +
      `selfgraph-hydradb-${port}), then retry`,
    { code: "store_not_started", field: "store" },
  );
}

/**
 * The length of a whole Bolt handshake reply at the start of the bytes, a version or a version manifest.
 *
 * @param reply (Buffer): the bytes the node has sent so far.
 * @return (number | null): the reply's length, or null until all of it has come.
 */
function handshakeLength(reply: Buffer): number | null {
  if (reply.length < 4) return null;
  if (reply.readUInt32BE(0) !== 0x1ff) return 4;
  let at = 4;
  const varint = (): number | null => {
    let value = 0;
    for (let shift = 0; at < reply.length; shift += 7) {
      const byte = reply[at++]!;
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    return null;
  };
  const count = varint();
  if (count === null) return null;
  at += 4 * count;
  return at <= reply.length && varint() !== null ? at : null;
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
    return Date.now() / 1000 - statSync(path).mtimeMs / 1000 > LOCK_SECONDS;
  } catch {
    return false;
  }
}

/**
 * Whether the holder of a start lock is gone: the lock is past its age limit, or on POSIX its pid is dead.
 *
 * A lock that cannot be read or parsed is stale only once it is past the age limit, so a lock another
 * process has yet to finish writing is never taken over.
 *
 * @param path (string): the lock file.
 * @return (boolean): true when the lock may be taken over.
 */
function staleLock(path: string): boolean {
  const text = readLock(path);
  if (text === null) return false;
  let at: number;
  let pid: number;
  try {
    const lock = JSON.parse(text) as { at?: unknown; pid?: unknown };
    at = Number(lock.at);
    pid = Number(lock.pid);
  } catch {
    return aged(path);
  }
  if (!Number.isFinite(at) || !Number.isFinite(pid)) return aged(path);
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
 * Start the project's node in the background with graph-node from PATH, else with Docker.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @param log (string): the file that takes the launcher's output.
 * @return (Promise<boolean>): false when neither graph-node nor docker is on PATH; throws StoreError when docker fails or
 * times out.
 */
async function launch(folder: string, port: number, log: string): Promise<boolean> {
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
  if (node === null && docker === null) return false;
  process.stderr.write(
    `selfgraph: starting this project's HydraDB node with ${node !== null ? "graph-node" : "docker"} at bolt://${address}\n`,
  );
  const out = openSync(log, "a");
  try {
    if (node !== null) {
      if (openssl !== null && !existsSync(nodeCert(folder))) makeCert(folder, openssl);
      spawn(node, [], { env: { ...process.env, ...env }, stdio: ["ignore", out, out], detached: true }).unref();
    } else {
<<<<<<< HEAD
      if (await runDocker([docker!, "image", "inspect", IMAGE], "ignore", DOCKER_LIMITS.other, address, false)) {
        process.stderr.write("selfgraph: pulling HydraDB image (~180 MB), first run only\n");
        await runDocker([docker!, "pull", IMAGE], out, DOCKER_LIMITS.pull, address);
=======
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
>>>>>>> 8cfe045d9 (Serialize local HydraDB node starts with a per-project lock)
      }
      if (volume) {
        const owner = process.getuid && process.getgid ? `${process.getuid()}:${process.getgid()}` : IMAGE_USER;
        const mount = `type=volume,src=${nodeVolume(folder)},dst=/vol`;
        const prepare = ["run", "--rm", "--user", "0:0", "--mount", mount, "--entrypoint", "sh", IMAGE];
        await runDocker([docker!, ...prepare, "-c", VOLUME_SCRIPT, owner], out, DOCKER_LIMITS.other, address);
      }
      await runDocker([docker!, ...startCommand(folder, port).slice(1)], out, DOCKER_LIMITS.other, address);
    }
  } finally {
    closeSync(out);
  }
  return true;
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
 * Find the project's node listening on its port, else, when allowed, start it and wait until it listens.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @param start (boolean): start a missing node with graph-node or Docker, as the start_local setting asks.
 * @return (Promise<boolean>): true when this call started the node, false when it was already listening; throws
 *   StoreError with code store_not_started when no node can be found or started.
 */
export async function ensureNode(folder: string, port: number, start = false): Promise<boolean> {
  if (await listening(port, folder)) return false;
  clearLeases(folder);
  const uri = `bolt://127.0.0.1:${port}`;
  const log = join(folder, "node.log");
  const command = startLine(folder, port);
  if (!start) {
    throw new StoreError(
      `no HydraDB node is running for this project at ${uri} and start_local is off; start it with: ${command}, ` +
        `or turn on ${settingHint("start_local")} to let SelfGraph start it with graph-node or docker`,
      { code: "store_not_started", field: "store" },
    );
  }
<<<<<<< HEAD
  if (!(await launch(folder, port, log))) {
    throw new StoreError(
      `no HydraDB node is running for this project at ${uri}, and neither graph-node nor docker is on PATH ` +
        "to start one; install Docker (https://docs.docker.com/get-docker/) and retry, or use a SQLite file " +
        `instead: ${STORE_SQLITE_HINT}`,
      { code: "store_not_started", field: "store" },
    );
  }
  const deadline = Date.now() + START_SECONDS * 1000;
  while (Date.now() < deadline) {
    if (await listening(port, folder)) return true;
=======
  const deadline = Date.now() + START_SECONDS * 1000;
  let held = takeLock(folder);
  while (held === null && !(await listening(port)) && Date.now() < deadline) {
>>>>>>> 8cfe045d9 (Serialize local HydraDB node starts with a per-project lock)
    await new Promise((done) => setTimeout(done, POLL_MS));
    held = takeLock(folder);
  }
  if (held !== null) {
    try {
      if (await listening(port)) return false;
      if (!(await launch(folder, port, log))) {
        throw new StoreError(
          `no HydraDB node is running for this project at ${uri}, and neither graph-node nor docker is on PATH ` +
            `to start one; start it with: ${command}`,
          { code: "store_not_started", field: "store" },
        );
      }
      while (Date.now() < deadline) {
        if (await listening(port)) return true;
        await new Promise((done) => setTimeout(done, POLL_MS));
      }
    } finally {
      releaseLock(folder, held);
    }
  }
  if (await listening(port)) return false;
  throw new StoreError(
    `the HydraDB node for this project did not listen at ${uri} within ${START_SECONDS} seconds; see ${pyRepr(log)}`,
    { code: "store_not_started", field: "store" },
  );
}

export class LocalHydraDBStore extends HydraDBStore {
  readonly folder: string;
  readonly port: number;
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
   */
  constructor(
    folder: string,
    database: string | null = null,
    start: boolean | "volume" = false,
    tenant: string | null = null,
    sub_tenant: string | null = null,
  ) {
    const port = nodePort(folder);
    const auth = nodeToken(folder);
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
   * Find or start the project's node, check it as HydraDBStore does, and wait until it accepts writes.
   *
   * @return (Promise<void>): resolves once the node accepts writes; throws StoreError when no node is found or
   *   started, another node holds the port, or the node does not accept writes within START_SECONDS.
   */
  override async initialize(): Promise<void> {
    const uri = `bolt://127.0.0.1:${this.port}`;
    const log = join(this.folder, "node.log");
    const started = await ensureNode(this.folder, this.port, this.start);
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
        if (exc.code === "store_auth_failed") {
          throw new StoreError(
            `the node at ${uri} rejected this project's token, so another project's HydraDB node or another ` +
              `Bolt service holds port ${this.port}; stop it (a node SelfGraph started with docker is the ` +
              `container selfgraph-hydradb-${this.port}), then start this project's node ` +
              `with: ${startLine(this.folder, this.port)}`,
            { cause: exc, code: "store_not_started", field: "store" },
          );
        }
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
          throw new StoreError(
            `the HydraDB node for this project at ${uri} did not accept writes within ${START_SECONDS} seconds; ` +
              `see ${pyRepr(log)}`,
            { cause: exc, code: "store_not_started", field: "store" },
          );
        }
        await new Promise((done) => setTimeout(done, POLL_MS));
      }
    }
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
      this.driver = hiddenDriver(this, `bolt://127.0.0.1:${relay.port}`, nodeToken(this.folder), {});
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
