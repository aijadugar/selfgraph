import { createRequire } from "node:module";

import type neo4j from "neo4j-driver";
import type { AuthToken, Config, Driver, QueryResult, Result } from "neo4j-driver";

import {
  connectionLost,
  connectionReason,
  errorMessage,
  escapeControls,
  maskUri,
  redactUri,
  requireEncodedUserinfo,
  StoreError,
  settingHint,
  splitScheme,
  TransientError,
  ValidationError,
} from "../errors.js";
import { isMissing, packageRequire } from "../internal/optional.js";
import { isPlainObject, pyRepr } from "../internal/py.js";
import { type CypherResult, checkResultDepth, type JsonValue } from "../models.js";
import { keysOf } from "../validate.js";
import { CONNECT_TIMEOUT, type CounterName, graphProperties, WRITE_COUNTER_NAMES } from "./cypherPrimitives.js";

const COUNTER_NAMES: ReadonlyArray<readonly [CounterName, string]> = [
  ...WRITE_COUNTER_NAMES,
  ["labelsAdded", "labels_added"],
  ["labelsRemoved", "labels_removed"],
];

let driverModule: typeof neo4j | undefined;

const BOLT_MAGIC = 0x6060b017;
const MAX_HANDSHAKE_BYTES = 4096;

interface ChannelBuffer {
  _buffer: Buffer;
  constructor: new (bytes: Buffer) => ChannelBuffer;
}

interface Channel {
  onmessage: (chunk: ChannelBuffer) => void;
  write: (bytes: ChannelBuffer) => void;
}

/**
 * The length of a whole Bolt handshake reply at the start of the bytes, a version or a version manifest.
 *
 * @param reply (Buffer): the bytes the server has sent so far.
 * @return (number | null): the reply's length, or null until all of it has come.
 */
export function handshakeLength(reply: Buffer): number | null {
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
 * Make neo4j-driver wait for a whole Bolt handshake reply, because it reads the reply from one packet and fails when the server's version manifest comes in several.
 *
 * @param load (NodeJS.Require): a require that finds the packages neo4j-driver depends on.
 * @return (void): nothing; a driver without the channel class is left as it is.
 */
function joinHandshakeReplies(load: NodeJS.Require): void {
  let channel: Channel | undefined;
  try {
    channel = load("neo4j-driver-bolt-connection").channel?.Channel?.prototype;
  } catch (exc) {
    if (!isMissing(exc, "neo4j-driver-bolt-connection")) throw exc;
  }
  if (!channel) return;
  const { write } = channel;
  channel.write = function (this: Channel, bytes) {
    if (bytes._buffer.length === 20 && bytes._buffer.readUInt32BE(0) === BOLT_MAGIC) {
      const receive = this.onmessage;
      let reply = Buffer.alloc(0);
      this.onmessage = (chunk) => {
        reply = Buffer.concat([reply, chunk._buffer]);
        if (handshakeLength(reply) === null && reply.length < MAX_HANDSHAKE_BYTES) return;
        this.onmessage = receive;
        receive(new chunk.constructor(reply));
      };
    }
    write.call(this, bytes);
  };
}

/**
 * Load neo4j-driver on first use, so an app that never opens a Bolt store never loads it.
 *
 * @return (typeof neo4j): the driver's default export; throws StoreError with code missing_package when it is not installed.
 */
function neo4jDriver(): typeof neo4j {
  if (driverModule) return driverModule;
  try {
    const load = packageRequire();
    driverModule = (load("neo4j-driver") as { default: typeof neo4j }).default;
    joinHandshakeReplies(createRequire(load.resolve("neo4j-driver")));
  } catch (exc) {
    if (!isMissing(exc, "neo4j-driver")) throw exc;
    throw new StoreError("the 'neo4j-driver' Bolt driver is required; npm install neo4j-driver", {
      code: "missing_package",
      cause: exc,
    });
  }
  return driverModule;
}

export type BoltAuth = string | readonly [string, string] | AuthToken | null | undefined;

const AUTH_MARKERS = ["security.unauthorized", "security.unauthenticated", "autherror", "authentication failure"];
const MISSING_DB_MARKERS = [
  "databasenotfound",
  "unknown graph database",
  "unknown database",
  "database does not exist",
  "graph not found",
];
const UNREACHABLE_MARKERS = [
  "serviceunavailable",
  "couldn't connect",
  "failed to establish",
  "connection refused",
  "connection acquisition timed out",
];
const SYNTAX_MARKERS = ["syntax", "parsing error", "parse error"];
const BOLT_SCHEMES = ["bolt", "bolt+s", "bolt+ssc", "neo4j", "neo4j+s", "neo4j+ssc"];
const DETAIL_CHARS = 120;

export interface BoltDriverConfig extends Omit<Config, "connectionTimeout" | "connectionAcquisitionTimeout"> {
  connectionTimeout?: number | undefined;
  connectionAcquisitionTimeout?: number | undefined;
}

export interface BoltStoreOptions extends BoltDriverConfig {
  auth?: BoltAuth | undefined;
  database?: string | null | undefined;
}

export const BOLT_KEYS = keysOf<BoltStoreOptions>({
  auth: true,
  database: true,
  encrypted: true,
  trust: true,
  trustedCertificates: true,
  fetchSize: true,
  maxConnectionPoolSize: true,
  maxTransactionRetryTime: true,
  maxConnectionLifetime: true,
  connectionAcquisitionTimeout: true,
  connectionLivenessCheckTimeout: true,
  connectionTimeout: true,
  disableAutoCommitRetries: true,
  disableLosslessIntegers: true,
  notificationFilter: true,
  useBigInt: true,
  logging: true,
  resolver: true,
  userAgent: true,
  telemetryDisabled: true,
  clientCertificate: true,
  encryptionProfiles: true,
});

/**
 * The code of a thrown value, or "" when it has none.
 *
 * @param exc (unknown): the thrown value.
 * @return (string): the error code.
 */
export function errorCode(exc: unknown): string {
  return typeof exc === "object" && exc !== null && "code" in exc ? String(exc.code ?? "") : "";
}

/**
 * Classify a Bolt error as a failed login, a missing database, a dropped connection, or an unreachable server.
 *
 * @param exc (unknown): the driver error.
 * @return ("auth" | "database" | "lost" | "unreachable" | null): the failure, or null when the error is something else.
 */
export function boltFailure(exc: unknown): "auth" | "database" | "lost" | "unreachable" | null {
  const name = exc instanceof Error ? exc.name : "";
  const lowered = `${errorCode(exc)} ${name} ${errorMessage(exc)}`.toLowerCase();
  if (AUTH_MARKERS.some((k) => lowered.includes(k))) return "auth";
  if (MISSING_DB_MARKERS.some((k) => lowered.includes(k))) return "database";
  if (connectionLost(exc)) return "lost";
  if (UNREACHABLE_MARKERS.some((k) => lowered.includes(k))) return "unreachable";
  return null;
}

/**
 * Map a failed login, missing database, or unreachable server to a StoreError, and a drop to a TransientError.
 *
 * @param exc (unknown): the driver error.
 * @param uri (string): the Bolt URI, for the message.
 * @param database (string | null): the database name, for the message.
 * @param hasAuth (boolean): whether the store was given credentials, so a failed login without them says so.
 * @return (StoreError | null): the error to throw, or null when the error is something else.
 */
export function boltError(exc: unknown, uri: string, database: string | null, hasAuth = true): StoreError | null {
  const failure = boltFailure(exc);
  if (failure === "auth" && !hasAuth) {
    return new StoreError(
      `authentication failed for ${maskUri(uri)}: no credentials were given; pass ${settingHint("auth")}`,
      { cause: exc, code: "store_auth_failed" },
    );
  }
  if (failure === "auth") {
    return new StoreError(`authentication failed for ${maskUri(uri)}: check the token/password`, {
      cause: exc,
      code: "store_auth_failed",
    });
  }
  if (failure === "database") {
    return new StoreError(database ? `database ${pyRepr(database)} not found` : "database not found", {
      cause: exc,
      code: "database_not_found",
    });
  }
  if (failure === "lost") {
    return new TransientError(`lost the connection to ${maskUri(uri)}: ${redactUri(connectionReason(exc), uri)}`, {
      cause: exc,
      code: "connection_lost",
    });
  }
  if (failure === "unreachable") return unreachableError(exc, uri);
  return null;
}

/**
 * The store_unreachable error for a Bolt server that could not be connected to.
 *
 * @param exc (unknown): the driver error.
 * @param uri (string): the Bolt URI, for the message.
 * @return (StoreError): the error to throw.
 */
function unreachableError(exc: unknown, uri: string): StoreError {
  return new StoreError(`could not connect to ${maskUri(uri)}: ${redactUri(connectionReason(exc), uri)}`, {
    cause: exc,
    code: "store_unreachable",
  });
}

/**
 * Keep a connection_lost error only when a new connection opens, since the driver words a failed connect the same way.
 *
 * @param err (unknown): the mapped error.
 * @param driver (Driver): the driver, to open a new connection.
 * @param uri (string): the Bolt URI, for the message.
 * @param database (string | null): the database name.
 * @return (unknown): err, or the error a new connection fails with.
 */
export async function confirmLost(
  err: unknown,
  driver: Driver,
  uri: string,
  database: string | null,
): Promise<unknown> {
  if (!(err instanceof TransientError) || err.code !== "connection_lost") return err;
  try {
    await driver.getServerInfo(database ? { database } : {});
    return err;
  } catch (exc) {
    const mapped = boltError(exc, uri, database);
    return mapped === null || mapped instanceof TransientError ? unreachableError(exc, uri) : mapped;
  }
}

/**
 * The first line of a syntax error's message, cut to a readable length, without the engine's expected-token list.
 *
 * @param exc (unknown): the driver error.
 * @return (string | null): the trimmed message, or null when the error is not a syntax error.
 */
export function syntaxDetail(exc: unknown): string | null {
  const message = errorMessage(exc);
  const lowered = `${errorCode(exc)} ${message}`.toLowerCase();
  if (!SYNTAX_MARKERS.some((k) => lowered.includes(k))) return null;
  const head = message.trim().split(/\r?\n/)[0] ?? "";
  return head.length <= DETAIL_CHARS ? head : `${head.slice(0, DETAIL_CHARS - 3)}...`;
}

/**
 * Map a Bolt query error to a connection StoreError, a TransientError for a retryable race, or a StoreError.
 *
 * @param exc (unknown): the driver error.
 * @param uri (string): the Bolt URI, for connection errors.
 * @param database (string | null): the database name, for a missing-database error.
 * @param engine (string): the engine name for the message.
 * @param transient ((lowered: string) => boolean): whether the lowercased error code and message is a retryable race.
 * @param hasAuth (boolean): whether the store was given credentials.
 * @return (StoreError): the library error.
 */
export function queryError(
  exc: unknown,
  uri: string,
  database: string | null,
  engine: string,
  transient: (lowered: string) => boolean,
  hasAuth = true,
): StoreError {
  const connection = boltError(exc, uri, database, hasAuth);
  if (connection !== null) return connection;
  const message = errorMessage(exc);
  if (transient(`${errorCode(exc)} ${message}`.toLowerCase())) {
    return new TransientError(`${engine} transaction conflict: ${message}`, { cause: exc });
  }
  return new StoreError(`${engine} query failed: ${escapeControls(syntaxDetail(exc) ?? message)}`, { cause: exc });
}

/**
 * Split "user:password" auth; a bare token is the password for defaultUser, and a pair passes through.
 *
 * @param auth (unknown): the auth setting: a string, a [user, password] pair, or null.
 * @param defaultUser (string): the user for a bare token.
 * @return ([string, string] | null): the user and password, or null without auth.
 */
export function parseAuth(auth: unknown, defaultUser = "neo4j"): [string, string] | null {
  if (auth == null || auth === "") return null;
  if (Array.isArray(auth) && auth.length === 2 && auth.every((part) => typeof part === "string")) {
    return [auth[0], auth[1]];
  }
  if (typeof auth !== "string") {
    throw new ValidationError("auth must be 'user:password', a bare token, or a [user, password] pair");
  }
  const i = auth.indexOf(":");
  return i < 0 ? [defaultUser, auth] : [auth.slice(0, i), auth.slice(i + 1)];
}

/**
 * Open a Bolt driver and keep it off the store's enumerable fields, so JSON and inspect never reach its credentials.
 *
 * @param store (object): the store that holds the driver.
 * @param uri (string): the Bolt URI.
 * @param auth (BoltAuth): the auth, as openDriver takes it.
 * @param config (BoltDriverConfig): extra driver config.
 * @return (Driver): the driver.
 */
export function hiddenDriver(store: object, uri: string, auth: BoltAuth, config: BoltDriverConfig): Driver {
  const driver = openDriver(uri, auth, config);
  Object.defineProperty(store, "driver", { value: driver, enumerable: false, writable: true, configurable: true });
  return driver;
}

/**
 * Open a Bolt driver with bounded connect timeouts.
 *
 * Throws ValidationError on an unencoded user or password and StoreError on a malformed URI or driver config.
 *
 * @param uri (string): the Bolt URI.
 * @param auth (BoltAuth): "user:password", a bare token (user neo4j), a [user, password] pair, a driver token, or null.
 * @param config (BoltDriverConfig): extra driver config; connectionTimeout and connectionAcquisitionTimeout are in seconds and default to 10.
 * @return (Driver): the driver.
 */
export function openDriver(uri: string, auth: BoltAuth, config: BoltDriverConfig): Driver {
  requireEncodedUserinfo(uri);
  const [rawScheme, address] = splitScheme(uri);
  const scheme = rawScheme.toLowerCase();
  if (!scheme) {
    throw new StoreError(`${pyRepr(maskUri(uri))} has no scheme; add bolt://, as in bolt://host:port`, {
      code: "invalid_setting",
      field: "uri",
    });
  }
  if (!BOLT_SCHEMES.includes(scheme)) {
    throw new StoreError(`${pyRepr(maskUri(uri))} is not a Bolt URI; use bolt://host:port`, {
      code: "invalid_setting",
      field: "uri",
    });
  }
  const host = address.split(/[/?#]/)[0]!;
  const port = /:([0-9]+)$/.exec(host.slice(host.lastIndexOf("@") + 1));
  if (port && !(Number(port[1]) >= 1 && Number(port[1]) <= 65535)) {
    throw new StoreError(`port ${BigInt(port[1]!)} in ${pyRepr(maskUri(uri))} is outside 1 to 65535`, {
      code: "invalid_setting",
      field: "uri",
    });
  }
  const driver = neo4jDriver();
  const pair = isPlainObject(auth) && typeof auth.scheme === "string" ? null : parseAuth(auth);
  const token = pair === null ? (auth as AuthToken | undefined) || undefined : driver.auth.basic(pair[0], pair[1]);
  const { connectionTimeout = CONNECT_TIMEOUT, connectionAcquisitionTimeout = CONNECT_TIMEOUT, ...rest } = config;
  try {
    return driver.driver(uri, token, {
      ...rest,
      connectionTimeout: connectionTimeout * 1000,
      connectionAcquisitionTimeout: connectionAcquisitionTimeout * 1000,
    });
  } catch (exc) {
    throw new StoreError(
      `cannot open a Bolt driver for ${pyRepr(maskUri(uri))}: ${redactUri(errorMessage(exc), uri)}`,
      {
        code: "invalid_setting",
        field: "uri",
      },
    );
  }
}

/**
 * Convert JS parameters to Bolt values, sending integral numbers as Bolt integers so the driver does not coerce them to floats.
 *
 * @param value (unknown): the parameter value.
 * @return (unknown): the Bolt-ready value.
 */
function toBolt(value: unknown): unknown {
  if (typeof value === "number") return Number.isSafeInteger(value) ? neo4jDriver().int(value) : value;
  if (typeof value === "bigint") return neo4jDriver().int(value.toString());
  if (Array.isArray(value)) return value.map(toBolt);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = toBolt(v);
    return out;
  }
  return value;
}

export const toBoltParams = (params: Record<string, unknown> | null | undefined): Record<string, unknown> =>
  toBolt(params ?? {}) as Record<string, unknown>;

/**
 * Convert Bolt graph values to plain JSON, keeping out-of-range integers as bigint so 64-bit ids round-trip exactly.
 *
 * @param value (unknown): the driver value.
 * @return (unknown): the plain value.
 */
function fromBolt(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  const {
    isDate,
    isDateTime,
    isDuration,
    isInt,
    isLocalDateTime,
    isLocalTime,
    isNode,
    isPath,
    isPoint,
    isRelationship,
    isTime,
  } = neo4jDriver();
  if (isInt(value)) return value.inSafeRange() ? value.toNumber() : value.toBigInt();
  if (isNode(value) || isRelationship(value)) return fromBolt(graphProperties(value.properties));
  if (isPath(value)) {
    return {
      nodes: (value.segments.length ? [value.start, ...value.segments.map((s) => s.end)] : [value.start]).map(fromBolt),
      relationships: value.segments.map((s) => fromBolt(s.relationship)),
    };
  }
  if (
    isDate(value) ||
    isDateTime(value) ||
    isLocalDateTime(value) ||
    isTime(value) ||
    isLocalTime(value) ||
    isDuration(value) ||
    isPoint(value)
  ) {
    return value.toString();
  }
  if (value instanceof Uint8Array || value instanceof Int8Array) {
    return Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
  }
  if (Array.isArray(value)) return value.map(fromBolt);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = fromBolt(v);
    return out;
  }
  return value;
}

/**
 * Drain a Bolt result into a CypherResult, with columns even when there are no rows, and the non-zero write counters.
 *
 * @param pending (Result): the lazy driver result.
 * @return (CypherResult): the rows and counters.
 */
export async function recordsToResult(pending: Result): Promise<CypherResult> {
  const columns = await pending.keys();
  const result: QueryResult = await pending;
  const rows = result.records.map((record) => {
    const row: Record<string, JsonValue> = {};
    for (const key of record.keys) row[String(key)] = fromBolt(record.get(key)) as JsonValue;
    return row;
  });
  const updates = result.summary.counters.updates();
  const counters: Record<string, number> = {};
  for (const [js, py] of COUNTER_NAMES) if (updates[js]) counters[py] = updates[js];
  checkResultDepth(rows);
  return { columns, rows, counters, warnings: [] };
}
