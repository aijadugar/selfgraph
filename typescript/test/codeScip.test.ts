import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { available } from "../src/code/parse.js";
import { readIndexes, SCIP_LIMITS } from "../src/code/scip.js";
import { type SelfGraph, ValidationError } from "../src/index.js";
import { descriptorPath } from "../src/internal/filePath.js";
import { callTool, close, configure } from "../src/mcp.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { buildCli, freshGraphs, KUZU_SPEC, runCli, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

interface Doc {
  path: string;
  as_?: string;
  encoding?: number;
  columns?: number;
  text?: string;
  at: [string, number, string, number, number?][];
}

interface Case {
  name: string;
  files: Record<string, string>;
  indexes: { root: string; docs: Doc[] }[];
  links: string[];
  notices: [string, string][];
  folder?: string;
  roots?: string[];
  edit?: Record<string, string>;
}

const FIXTURES = fileURLToPath(new URL("../../tests/fixtures", import.meta.url));
const SHARED = JSON.parse(readFileSync(join(FIXTURES, "scip_cases.json"), "utf8")) as {
  cases: Case[];
  damaged: [string, string, number][];
};
const UNTYPED = SHARED.cases.find((c) => c.name === "a call on an untyped parameter")!;
const UNITS: Record<number, (text: string) => number> = {
  1: (text) => Buffer.byteLength(text),
  2: (text) => text.length,
  3: (text) => [...text].length,
};

/** Encode a protobuf varint. @param value (number): the number. @return (Buffer): its bytes. */
function varint(value: number): Buffer {
  const out: number[] = [];
  let rest = value;
  for (; rest > 0x7f; rest >>= 7) out.push((rest & 0x7f) | 0x80);
  return Buffer.from([...out, rest]);
}

/** Encode one protobuf field. @param number (number): the field number. @param data (Buffer | string | number): the value. @return (Buffer): the field. */
function part(number: number, data: Buffer | string | number): Buffer {
  if (typeof data === "number") return Buffer.concat([varint(number << 3), varint(data)]);
  const bytes = Buffer.from(data as string);
  return Buffer.concat([varint((number << 3) | 2), varint(bytes.length), bytes]);
}

/**
 * Encode a SCIP document of a shared case.
 *
 * @param doc (Doc): its path, encoding, stored text, and occurrences as [text, which one, symbol, defines, length].
 * @param text (string): the file's text, in which the occurrences are looked up.
 * @return (Buffer): the Document message.
 */
function documentOf(doc: Doc, text: string): Buffer {
  const encoding = doc.encoding ?? 1;
  const units = UNITS[doc.columns ?? (encoding || 1)]!;
  const out = [part(1, doc.as_ ?? doc.path)];
  if (doc.text !== undefined) out.push(part(5, doc.text));
  if (encoding) out.push(part(6, encoding));
  for (const [find, nth, symbol, defines, size] of doc.at) {
    let at = -1;
    for (let i = 0; i <= nth; i++) at = text.indexOf(find, at + 1);
    if (at < 0) throw new Error(`${find} is not in ${doc.path}`);
    const row = text.slice(0, at).split("\n").length - 1;
    const start = text.lastIndexOf("\n", at - 1) + 1;
    const columns = [0, size ?? find.length].map((n) => units(text.slice(start, at + n)));
    const range = Buffer.concat([row, ...columns].map(varint));
    out.push(part(2, Buffer.concat([part(1, range), part(2, symbol), part(3, defines)])));
  }
  return Buffer.concat(out);
}

/**
 * Write a shared case's files and SCIP indexes.
 *
 * @param shared (Case): the case.
 * @param home (string): an empty folder.
 * @return ([string[], string[]]): the roots and the SCIP files.
 */
function writeCase(shared: Case, home: string): [string[], string[]] {
  const folder = join(home, "project", shared.folder ?? "");
  for (const [path, text] of Object.entries(shared.files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  const scip = shared.indexes.map((index, i) => {
    const root = index.root
      .replace("{ROOT}", pathToFileURL(folder).href.replace(/\/$/, ""))
      .replace("{PARENT}", pathToFileURL(join(home, "project")).href);
    const docs = index.docs.map((doc) => part(2, documentOf(doc, shared.files[doc.path]!)));
    const file = join(home, `index${i}.scip`);
    writeFileSync(file, Buffer.concat([part(1, Buffer.concat([part(2, part(1, "test")), part(3, root)])), ...docs]));
    return file;
  });
  for (const [path, text] of Object.entries(shared.edit ?? {})) writeFileSync(join(folder, path), text);
  return [(shared.roots ?? [""]).map((root) => join(folder, root)), scip];
}

/**
 * List the graph's call links.
 *
 * @param g (SelfGraph): the graph.
 * @param options (object): options for relations.list.
 * @return (Promise<string[]>): each as "from TYPE to resolution", sorted.
 */
async function links(g: SelfGraph, options: { as_of?: Date } = {}): Promise<string[]> {
  const { items } = await g.relations.list({ limit: 1000, ...options });
  return items
    .filter((r) => r.type === "CALLS" || r.type === "CONSTRUCTS")
    .map((r) => `${r.from_entity} ${r.type} ${r.to_entity} ${r.properties.resolution}`)
    .sort();
}

/**
 * Take the error a call fails with.
 *
 * @param call (Promise<unknown>): the call.
 * @return (Promise<[string, string | null, string]>): its code, field, and first line.
 */
async function failure(call: Promise<unknown>): Promise<[string, string | null, string]> {
  const error = await call.then(
    () => null,
    (exc: unknown) => exc,
  );
  if (!(error instanceof ValidationError)) throw error ?? new Error("the call did not fail");
  return [error.code, error.field ?? null, error.message.split("\n")[0]!];
}

describe.skipIf(!available("python"))("SCIP indexes in code index", () => {
  const open = freshGraphs(KUZU_SPEC, "code_scip");
  const dir = tempDir("sg-code-scip-");
  const uri = tempKuzu("sg-code-scip-db-");
  const limits = { ...SCIP_LIMITS };
  let count = 0;
  const home = () => {
    const path = join(dir, String(count++));
    mkdirSync(path);
    return path;
  };
  beforeAll(buildCli);
  afterAll(close);
  afterEach(() => {
    Object.assign(SCIP_LIMITS, limits);
    vi.restoreAllMocks();
  });

  it.each(SHARED.cases)("settles calls as the shared cases say: $name", async (shared) => {
    const [roots, scip] = writeCase(shared, home());
    const g = open();
    const result = await g.code.index(roots, { scip });
    expect(await links(g)).toEqual([...shared.links].sort());
    const notices = result.notices.filter((n) => n.code.startsWith("scip"));
    expect(notices.map((n) => [n.path.split(/[\\/]/).pop(), n.code])).toEqual(shared.notices);
  });

  it.each(SHARED.damaged)("fails on the damaged file %s before anything is written", async (data, why, at) => {
    const folder = home();
    writeFileSync(join(folder, "a.py"), "def a(): pass\n");
    const file = join(folder, "bad.scip");
    writeFileSync(file, Buffer.from(data, "hex"));
    const g = open();
    expect(await failure(g.code.index(folder, { scip: [file] }))).toEqual([
      "invalid_argument",
      "scip",
      `SCIP file '${file}' is damaged at byte ${at}: ${why}`,
    ]);
    expect((await g.entities.list({ limit: 5 })).items).toEqual([]);
  });

  it("never fails in another way on a cut or changed index", () => {
    const data = readFileSync(join(FIXTURES, "code-scip", "go", "index.scip"));
    const file = join(home(), "cut.scip");
    let failed = 0;
    for (let at = 0; at < data.length; at += 7) {
      for (const tail of [Buffer.alloc(0), Buffer.concat([Buffer.from([0xff]), data.subarray(at + 1)])]) {
        writeFileSync(file, Buffer.concat([data.subarray(0, at), tail]));
        try {
          readIndexes([file]);
        } catch (error) {
          expect(error).toBeInstanceOf(ValidationError);
          expect((error as Error).message).toContain("is damaged at byte");
          failed += 1;
        }
      }
    }
    expect(failed).toBeGreaterThan(100);
  });

  it("does not read a file whose folder is swapped for a link out of it", async () => {
    const folder = realpathSync(home());
    const [base, away] = [join(folder, "work"), join(folder, "away")];
    for (const dir of [base, away]) {
      mkdirSync(dir);
      copyFileSync(join(FIXTURES, "code-scip", "go", "index.scip"), join(dir, "index.scip"));
    }
    const file = join(base, "index.scip");
    const inside = { base, pathOf: await descriptorPath.get() };
    expect(readIndexes([file], inside)).toHaveLength(1);
    renameSync(base, join(folder, "moved"));
    symlinkSync(away, base, "junction");
    expect(readIndexes([file])).toHaveLength(1);
    expect(() => readIndexes([file], inside)).toThrow("cannot be read as a regular file");
  });

  it("links the same with many documents of one file", async () => {
    const index = UNTYPED.indexes[0]!;
    const docs = Array.from({ length: 40 }, () => index.docs).flat();
    const [roots, scip] = writeCase({ ...UNTYPED, indexes: [{ ...index, docs }] }, home());
    const g = open();
    await g.code.index(roots, { scip });
    expect(await links(g)).toEqual(UNTYPED.links);
  });

  it("refuses a file that is missing, irregular, or too large", async () => {
    const folder = home();
    const big = join(folder, "big.scip");
    writeFileSync(big, "");
    truncateSync(big, SCIP_LIMITS.bytes + 1);
    const g = open();
    const root = join(FIXTURES, "code-scip");
    for (const [path, why] of [
      [join(folder, "none.scip"), "does not exist"],
      [folder, "cannot be read as a regular file"],
      [big, "takes the SCIP files over 134217728 bytes; pass an index of a smaller project"],
    ] as const) {
      const expected = ["invalid_argument", "scip", `SCIP file '${path}' ${why}`];
      expect(await failure(g.code.index(root, { scip: [path] }))).toEqual(expected);
    }
    unlinkSync(big);
    await expect(g.code.index(root, { scip: "index.scip" as unknown as string[] })).rejects.toThrow(
      "scip must be a list of strings, got str",
    );
    const index = join(root, "go", "index.scip");
    for (const unit of ["documents", "occurrences"] as const) {
      Object.assign(SCIP_LIMITS, limits, { [unit]: 3 });
      await expect(g.code.index(root, { scip: [index, index] })).rejects.toThrow(
        `the SCIP files hold more than 3 ${unit}`,
      );
    }
    expect((await g.entities.list({ limit: 5 })).items).toEqual([]);
  });

  it("quotes the call, writes nothing twice, and retires the links without the index", async () => {
    const [roots, scip] = writeCase(UNTYPED, home());
    const g = open();
    await g.code.index(roots, { scip });
    const [link] = (await g.relations.list({ type: "CALLS" })).items;
    const [quote] = (await g.relations.evidence(link!.id)).items;
    expect([link!.properties, quote!.quote, quote!.source_id]).toEqual([
      { lines: [2], resolution: "scip" },
      "service.save()",
      "app.py",
    ]);
    const again = await g.code.index(roots, { scip });
    expect(again.files.map((f) => f.status)).toEqual(["unchanged", "unchanged"]);
    const after = await g.code.index(roots);
    expect(after.files.map((f) => [f.path, f.status])).toEqual([
      ["app.py", "updated"],
      ["repo.py", "unchanged"],
    ]);
    expect(await links(g)).toEqual([]);
    expect(await links(g, { as_of: link!.created_at })).toEqual(UNTYPED.links);
  });

  it("is taken by the CLI, and by MCP only inside the working directory", async () => {
    const [[root], [scip]] = writeCase(UNTYPED, home()) as [[string], [string]];
    const store = ["--store", "kuzu", "--uri", join(home(), "cli.kuzu")];
    runCli([...store, "code", "index", root, "--scip", scip]);
    const listed = runCli([...store, "relation", "list", "--type", "CALLS"]);
    expect(JSON.stringify(listed)).toContain("scip");
    copyFileSync(scip, join(root, "inside.scip"));
    const outside = [scip, "../index0.scip", "."];
    try {
      symlinkSync(scip, join(root, "link.scip"));
      symlinkSync("../none.scip", join(root, "dangling.scip"));
      outside.push("link.scip", "dangling.scip");
    } catch {}
    expect(existsSync(join(root, "inside.scip"))).toBe(true);
    vi.spyOn(process, "cwd").mockReturnValue(root);
    await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: uri, namespace: uniqueNs("mcp-scip") });
    for (const path of outside) {
      const { result, isError } = await callTool("index_code", { scip: [path] });
      expect(isError).toBe(true);
      expect(result).toMatchObject({
        code: "invalid_argument",
        field: "scip",
        error: `index_code reads only SCIP files inside the server's working directory; '${path}' is outside it`,
      });
    }
    const { result } = await callTool("index_code", { scip: ["inside.scip"] });
    expect(result).toMatchObject({ counts: { added: 2 } });
  });
});
