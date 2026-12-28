import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ValidationError } from "../src/errors.js";
import { DEFAULT_SETTINGS } from "../src/index.js";
import { pyRepr } from "../src/internal/py.js";
import { allowedHosts, type HttpOptions, httpOptions, httpRefusal, runHttp } from "../src/mcp.js";
import { CLI, tempKuzu } from "./helpers.js";

const FACTS = {
  entities: [
    { name: "Ann", type: "Person" },
    { name: "Acme", type: "Company" },
  ],
  relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" }],
};
const settings = { ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("selfgraph-mcp-http-") };

afterEach(() => {
  vi.unstubAllEnvs();
});

/**
 * Ask the OS for a port nothing listens on.
 *
 * @return (Promise<number>): the port.
 */
function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/**
 * POST an empty JSON body and return the status and body, whatever the status.
 *
 * @param url (string): the endpoint.
 * @param headers (Record<string, string>): extra request headers.
 * @return (Promise<[number, string]>): the status and the response text.
 */
function post(url: string, headers: Record<string, string>): Promise<[number, string]> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolve([res.statusCode ?? 0, body]));
    });
    req.on("error", reject);
    req.end("{}");
  });
}

/**
 * Send one JSON-RPC message the way an MCP client does and return the status, session id, and body.
 *
 * @param url (string): the endpoint.
 * @param body (unknown): the JSON-RPC message.
 * @param session (string | undefined): the session id to send, if any.
 * @param method (string): the HTTP method.
 * @return (Promise<[number, string | undefined, string]>): the status, the mcp-session-id header, and the response text.
 */
function rpc(
  url: string,
  body: unknown,
  session?: string,
  method = "POST",
): Promise<[number, string | undefined, string]> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: "Bearer s3cret",
    ...(session === undefined ? {} : { "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" }),
  };
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => {
        text += chunk;
      });
      res.on("end", () => resolve([res.statusCode ?? 0, res.headers["mcp-session-id"] as string | undefined, text]));
    });
    req.on("error", reject);
    req.end(method === "POST" ? JSON.stringify(body) : undefined);
  });
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
};
const PING = { jsonrpc: "2.0", id: 2, method: "ping" };
const NOT_FOUND = '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Session not found"}}';
const TOO_MANY = '{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Too many open sessions"}}';

/**
 * Open a session with a bare initialize request and return its id.
 *
 * @param url (string): the endpoint.
 * @return (Promise<string>): the session id.
 */
async function openSession(url: string): Promise<string> {
  const [status, session] = await rpc(url, INITIALIZE);
  expect(status).toBe(200);
  return session!;
}

const PROXIED = "; behind a reverse proxy, pass its public name to --allowed-host (or SELFGRAPH_MCP_ALLOWED_HOSTS)";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Open one MCP session over HTTP with the bearer token and call tools in order.
 *
 * @param url (string): the endpoint.
 * @param calls ([string, Record<string, unknown>][]): the tool names and arguments.
 * @param token (string): the bearer token to send.
 * @return (Promise<Record<string, unknown>[]>): each call's structured content.
 */
async function sessionCalls(url: string, calls: [string, Record<string, unknown>][], token = "s3cret") {
  const client = new Client({ name: "test", version: "0" });
  const headers = { Authorization: `Bearer ${token}` };
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  const out: Record<string, unknown>[] = [];
  for (const [name, args] of calls) {
    out.push((await client.callTool({ name, arguments: args })).structuredContent as Record<string, unknown>);
  }
  await client.close();
  return out;
}

describe("MCP over HTTP", () => {
  it("needs the token and a loopback host, and keeps hints and evidence per session", async () => {
    vi.stubEnv("SELFGRAPH_MCP_TOKEN", "s3cret");
    const server = await runHttp(settings, { port: await freePort(), allowedHosts: ["graph.example.com"] });
    try {
      expect(await post(server.url, {})).toEqual([401, '{"error":"a valid bearer token is required"}']);
      expect((await post(server.url, { Authorization: "Bearer wrong" }))[0]).toBe(401);
      expect(await post(server.url, { Host: "evil.example:80" })).toEqual([
        403,
        `{"error":"the Host header must name a loopback address${PROXIED}"}`,
      ]);
      expect(await post(server.url, { Origin: "http://evil.example" })).toEqual([
        403,
        `{"error":"the Origin header must name a loopback address${PROXIED}"}`,
      ]);
      expect(await post(server.url, { Host: "Graph.Example.com:443", Origin: "https://graph.example.com" })).toEqual([
        401,
        '{"error":"a valid bearer token is required"}',
      ]);
      const numbered: [string, Record<string, unknown>] = ["retrieve", { query: "Ann", numbered: true }];
      const calls: [string, Record<string, unknown>][] = [
        ["list_namespaces", {}],
        ["nope", {}],
        ["nope", {}],
        ["insert_facts", { facts: FACTS }],
        numbered,
      ];
      const first = await sessionCalls(server.url, [...calls, numbered]);
      const second = await sessionCalls(server.url, [calls[1]!, numbered]);
      expect(first[0]!.active).toBe("default");
      expect(first[1]!.error).toBe("unknown tool 'nope'");
      expect(first[1]).toHaveProperty("hint");
      expect(first[2]).not.toHaveProperty("hint");
      expect(second[0]).toHaveProperty("hint");
      const evidence = (result: Record<string, unknown> | undefined) => result!.evidence as { n: number }[];
      const held = evidence(first[4]).length;
      expect(held).toBeGreaterThan(0);
      expect(evidence(first[5])[0]!.n).toBe(held + 1);
      expect(evidence(second[1])[0]!.n).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("expires an idle session, closes it, and answers its id as the Python server does", async () => {
    vi.stubEnv("SELFGRAPH_MCP_TOKEN", "s3cret");
    const server = await runHttp(settings, { port: await freePort() }, { idleMs: 300, maxSessions: 10 });
    try {
      const session = await openSession(server.url);
      expect((await rpc(server.url, PING, session))[0]).toBe(200);
      await pause(700);
      expect(await rpc(server.url, PING, session)).toEqual([404, undefined, NOT_FOUND]);
      expect(await rpc(server.url, PING, "no-such-session")).toEqual([404, undefined, NOT_FOUND]);
    } finally {
      await server.close();
    }
  });

  it("keeps a session that stays active past the idle timeout", async () => {
    vi.stubEnv("SELFGRAPH_MCP_TOKEN", "s3cret");
    const server = await runHttp(settings, { port: await freePort() }, { idleMs: 400, maxSessions: 10 });
    try {
      const session = await openSession(server.url);
      for (let beat = 0; beat < 6; beat++) {
        await pause(150);
        expect((await rpc(server.url, PING, session))[0]).toBe(200);
      }
      await pause(800);
      expect(await rpc(server.url, PING, session)).toEqual([404, undefined, NOT_FOUND]);
    } finally {
      await server.close();
    }
  });

  it("refuses a new session over the cap with 503 until one closes", async () => {
    vi.stubEnv("SELFGRAPH_MCP_TOKEN", "s3cret");
    const server = await runHttp(settings, { port: await freePort() }, { idleMs: 60_000, maxSessions: 2 });
    try {
      const first = await openSession(server.url);
      const second = await openSession(server.url);
      expect(await rpc(server.url, INITIALIZE)).toEqual([503, undefined, TOO_MANY]);
      expect((await rpc(server.url, PING, second))[0]).toBe(200);
      expect((await rpc(server.url, null, first, "DELETE"))[0]).toBe(200);
      expect(await rpc(server.url, PING, first)).toEqual([404, undefined, NOT_FOUND]);
      await openSession(server.url);
    } finally {
      await server.close();
    }
  });

  it("always needs a token on loopback and logs refusals, with a token given or made", async () => {
    vi.stubEnv("SELFGRAPH_MCP_TOKEN", "");
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      for (const fixed of [null, "fixed-token"]) {
        lines.length = 0;
        const server = await runHttp(settings, { port: await freePort(), token: fixed ?? undefined });
        try {
          const shown = lines.join("");
          const banner = shown.match(
            /^selfgraph mcp: serving (\S+); no token was set, so every request must send 'Authorization: Bearer ([A-Za-z0-9_-]{43})'; set a fixed token with SELFGRAPH_MCP_TOKEN or --token-file\n$/,
          );
          if (fixed === null) expect(banner?.[1]).toBe(server.url);
          else
            expect(shown).toBe(
              `selfgraph mcp: serving ${server.url}; every request must send the bearer token that was set\n`,
            );
          const token = fixed ?? banner![2]!;
          lines.length = 0;
          expect(await post(server.url, {})).toEqual([401, '{"error":"a valid bearer token is required"}']);
          expect(lines).toEqual([
            "selfgraph mcp: refused a request from 127.0.0.1 with 401: a valid bearer token is required\n",
          ]);
          expect((await sessionCalls(server.url, [["list_namespaces", {}]], token))[0]!.active).toBe("default");
        } finally {
          await server.close();
        }
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("answers /healthz without a token and logs served requests only when asked", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      for (const accessLog of [false, true]) {
        const server = await runHttp(settings, { port: await freePort(), token: "fake-token-0123456789", accessLog });
        try {
          lines.length = 0;
          const base = server.url.replace(/\/mcp$/, "");
          const health = await fetch(`${base}/healthz`);
          expect([health.status, await health.text()]).toEqual([200, '{"status":"ok"}']);
          const [status] = await post(`${server.url}?x=1`, { Authorization: "Bearer fake-token-0123456789" });
          expect(status).not.toBe(401);
          await pause(50);
          expect(lines).toEqual(accessLog ? [`selfgraph mcp: served POST /mcp from 127.0.0.1 with ${status}\n`] : []);
        } finally {
          await server.close();
        }
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("checks the token of a request whose path is not a valid URL", async () => {
    const server = await runHttp(settings, { port: await freePort(), token: "fake-token-0123456789" });
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const { hostname, port } = new URL(server.url);
      const statusOf = (path: string, headers: Record<string, string> = {}) =>
        new Promise<number | undefined>((resolve, reject) => {
          request({ hostname, port, path, headers }, (res) => {
            res.resume();
            resolve(res.statusCode);
          })
            .once("error", reject)
            .end();
        });
      for (const path of ["//", "//[", "/healthz/", "/%68ealthz", "/x/../healthz"]) {
        expect([path, await statusOf(path)]).toEqual([path, 401]);
        expect([path, await statusOf(path, { Authorization: "Bearer fake-token-0123456789" })]).toEqual([path, 404]);
      }
    } finally {
      spy.mockRestore();
      await server.close();
    }
  });

  it("names a port in use before announcing itself", async () => {
    const held = createServer();
    await new Promise<void>((resolve) => held.listen(0, "127.0.0.1", resolve));
    const { port } = held.address() as { port: number };
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const error = await runHttp(settings, { port, token: "fake-token" }).catch((exc: unknown) => exc);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error).toMatchObject({
        code: "invalid_setting",
        field: "port",
        message: `port ${port} on 127.0.0.1 is already in use; stop what listens there or pass another --port`,
      });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      await new Promise((resolve) => held.close(resolve));
    }
  });

  it("names a host this machine does not have", async () => {
    const options = { host: "192.0.2.1", port: 8765, token: "fake-token-0123456789" };
    await expect(runHttp(settings, options)).rejects.toMatchObject({
      name: "ValidationError",
      code: "invalid_setting",
      field: "host",
      message: "cannot listen on port 8765 of 192.0.2.1; pass a --host this machine has and a --port you may open",
    });
  });

  it("reads the token file", () => {
    vi.stubEnv("SELFGRAPH_MCP_TOKEN", "from-the-env-0123456789");
    const path = join(mkdtempSync(join(tmpdir(), "selfgraph-token-")), "token");
    writeFileSync(path, "fake-token-0123456789\n");
    expect(httpOptions({ host: "0.0.0.0", tokenFile: path })).toEqual({
      host: "0.0.0.0",
      port: 8765,
      token: "fake-token-0123456789",
    });
    for (const [token, text, message] of [
      ["fake-token-0123456789", "x", "pass --token or --token-file, not both"],
      [undefined, "\n", `the token file ${pyRepr(path)} is empty`],
    ] as const) {
      writeFileSync(path, text);
      expect(() => httpOptions({ host: "127.0.0.1", token, tokenFile: path })).toThrow(
        expect.objectContaining({ code: "invalid_setting", field: "token", message }),
      );
    }
  });

  it("refuses a short token only off loopback", () => {
    vi.stubEnv("SELFGRAPH_MCP_TOKEN", "");
    const error = (() => {
      try {
        return httpOptions({ host: "0.0.0.0", token: "a" });
      } catch (exc) {
        return exc;
      }
    })();
    expect(error).toBeInstanceOf(ValidationError);
    expect(error).toMatchObject({
      code: "invalid_setting",
      field: "token",
      message:
        "host '0.0.0.0' is not a loopback address, so the token must be at least 16 characters, got 1; pass a " +
        "random one, such as the output of openssl rand -hex 32",
    });
    expect(httpOptions({ host: "127.0.0.1", token: "a" })).toEqual({ host: "127.0.0.1", port: 8765, token: "a" });
    expect(httpOptions({ host: "0.0.0.0", port: "8765", token: "x".repeat(16) })).toEqual({
      host: "0.0.0.0",
      port: 8765,
      token: "x".repeat(16),
    });
  });

  it.each(["fake-token-0123456789\r", "fake-token-0123456789 ", "\tfake-token-0123456789", "fake\x7ftoken"])(
    "refuses a token no client can send: %j",
    (token) => {
      vi.stubEnv("SELFGRAPH_MCP_TOKEN", "");
      const refused = (options: HttpOptions) => {
        try {
          return httpOptions(options);
        } catch (exc) {
          return exc;
        }
      };
      const error = refused({ host: "127.0.0.1", token });
      expect(error).toBeInstanceOf(ValidationError);
      expect(error).toMatchObject({
        code: "invalid_setting",
        field: "token",
        message:
          "the token has leading or trailing whitespace or a control character, which no HTTP client can send; " +
          "remove it, such as a \\r left by a file saved with Windows line endings",
      });
      vi.stubEnv("SELFGRAPH_MCP_TOKEN", token);
      expect(refused({ host: "127.0.0.1" })).toBeInstanceOf(ValidationError);
      expect(httpOptions({ host: "127.0.0.1", token: "fake token" })).toEqual({
        host: "127.0.0.1",
        port: 8765,
        token: "fake token",
      });
    },
  );

  it("names the variable a bad token or allowed host came from", async () => {
    for (const [name, value, field] of [
      ["SELFGRAPH_MCP_TOKEN", "fake token ", "token"],
      ["SELFGRAPH_MCP_ALLOWED_HOSTS", "a.example,b/c", "allowed_hosts"],
    ] as const) {
      vi.stubEnv(name, value);
      const failed = (await runHttp(settings, {}).catch((exc) => exc)) as ValidationError;
      expect(failed).toMatchObject({ field, message: expect.stringMatching(new RegExp(` \\(from ${name}\\)$`)) });
      expect(failed.message).not.toContain("fake token");
      vi.stubEnv(name, "");
    }
    const path = join(mkdtempSync(join(tmpdir(), "selfgraph-token-")), "token");
    writeFileSync(path, "fake token \n");
    vi.stubEnv("SELFGRAPH_MCP_TOKEN", "fake token ");
    const failed = (await runHttp(settings, { tokenFile: path }).catch((exc) => exc)) as ValidationError;
    expect(failed.message).toContain("the token has leading or trailing whitespace");
    expect(failed.message).not.toContain("from SELFGRAPH_MCP_TOKEN");
  });

  it("refuses a token outside ASCII", () => {
    expect(() => httpOptions({ host: "127.0.0.1", token: "fake-t\u00f6ken-0123456789" })).toThrow(
      expect.objectContaining({
        code: "invalid_setting",
        field: "token",
        message:
          "the token has a character outside ASCII, which HTTP clients refuse or encode differently; " +
          "pass a random one, such as the output of openssl rand -hex 32",
      }),
    );
  });

  it("takes the bearer scheme in any case", () => {
    for (const sent of ["Bearer fake-token", "bearer fake-token", "BEARER fake-token"])
      expect(httpRefusal({ authorization: sent }, false, "fake-token")).toBeNull();
    for (const sent of ["Bearer other", "Basic fake-token", "bearerfake-token", "Bearer  fake-token"])
      expect(httpRefusal({ authorization: sent }, false, "fake-token")).toEqual([
        401,
        "a valid bearer token is required",
      ]);
  });

  it("accepts only the allowed hosts on loopback", () => {
    const allowed = allowedHosts(["Graph.Example.com", "[FD00::1]"]);
    const token = { authorization: "Bearer fake-token" };
    for (const [host, origin] of [
      ["graph.example.com:443", "https://GRAPH.example.com"],
      ["[fd00::1]:8443", "http://[fd00::1]"],
    ] as const) {
      expect(httpRefusal({ ...token, host, origin }, true, "fake-token", allowed)).toBeNull();
      expect(httpRefusal({ ...token, host }, true, "fake-token")?.[0]).toBe(403);
    }
    expect(httpRefusal({ ...token, host: "evil.example" }, true, "fake-token", allowed)?.[0]).toBe(403);
    expect(httpRefusal({ ...token, host: "127.0.0.1", origin: "http://evil.example" }, true, "x", allowed)).toEqual([
      403,
      `the Origin header must name a loopback address${PROXIED}`,
    ]);
  });

  it("reads SELFGRAPH_MCP_ALLOWED_HOSTS only without the option", () => {
    vi.stubEnv("SELFGRAPH_MCP_ALLOWED_HOSTS", " Graph.Example.com, 10.0.0.5 ,");
    expect(allowedHosts()).toEqual(new Set(["graph.example.com", "10.0.0.5"]));
    expect(allowedHosts(["other.example"])).toEqual(new Set(["other.example"]));
    vi.stubEnv("SELFGRAPH_MCP_ALLOWED_HOSTS", "");
    expect(allowedHosts()).toEqual(new Set());
  });

  it.each(["SIGINT", "SIGTERM"] as const)("keeps the CLI server up until %s, then closes it", async (signal) => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}/mcp`;
    const child = spawn(
      process.execPath,
      [
        CLI,
        "--store",
        "kuzu",
        "--uri",
        tempKuzu("selfgraph-mcp-cli-"),
        "mcp",
        "--transport",
        "http",
        "--port",
        `${port}`,
        "--allowed-host",
        "graph.example.com",
      ],
      { env: { ...process.env, SELFGRAPH_MCP_TOKEN: "s3cret" }, stdio: "ignore" },
    );
    const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
      child.once("exit", (code, sig) => resolve([code, sig])),
    );
    try {
      let listed: Record<string, unknown> | undefined;
      for (let tries = 0; listed === undefined && child.exitCode === null && tries < 200; tries++) {
        listed = (await sessionCalls(url, [["list_namespaces", {}]]).catch(() => []))[0];
        if (listed === undefined) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect([child.exitCode, listed?.active]).toEqual([null, "default"]);
      expect((await post(url, { Host: "graph.example.com" }))[0]).toBe(401);
      child.kill(signal);
      expect(await exited).toEqual([null, signal]);
      expect(await post(url, {}).catch((exc: NodeJS.ErrnoException) => exc.code)).toBe("ECONNREFUSED");
    } finally {
      child.kill("SIGKILL");
    }
  });

  it.each([
    [
      { host: "0.0.0.0" },
      "token",
      "host '0.0.0.0' is not a loopback address, so the server needs a token; set SELFGRAPH_MCP_TOKEN (or pass --token-file or --token)",
    ],
    ...["https://graph.example.com", "graph.example.com:443", "*", ""].map((name): [HttpOptions, string, string] => [
      { allowedHosts: [name] },
      "allowed_hosts",
      `allowed host '${name}' must be a host name or IP address without a scheme, port, or path, such as ` +
        "graph.example.com",
    ]),
    [{ port: "http" }, "port", "port must be an integer from 1 to 65535, got 'http'"],
    [{ port: 70000 }, "port", "port must be an integer from 1 to 65535, got 70000"],
  ])("refuses bad options before serving: %o", async (options, field, message) => {
    vi.stubEnv("SELFGRAPH_MCP_TOKEN", "");
    const error = await runHttp(settings, options).catch((exc: unknown) => exc);
    expect(error).toBeInstanceOf(ValidationError);
    expect([(error as ValidationError).code, (error as ValidationError).field]).toEqual(["invalid_setting", field]);
    expect((error as ValidationError).message.split("\n")[0]).toBe(message);
  });
});
