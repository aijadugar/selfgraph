import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const ROOT = new URL("../../", import.meta.url);
const DOC_DIRS: Array<[string, boolean]> = [
  ["", false],
  ["docs", true],
  ["skill", true],
  ["typescript", false],
];
const BLOCK = /^( *)```(?:ts|typescript|javascript)\n(.*?)^\1```/gms;
const PRELUDE = 'import type { SelfGraph as DocsGraph } from "@hydradb/selfgraph";\nexport {};\n';
const GRAPH = "declare const graph: DocsGraph;\n";
const NAME_CODES = new Set([2304, 2305, 2552, 2724, 2339, 2551, 18004]);
const MISSING_MODULE = 2307;

/**
 * List every TypeScript block in the docs, in page order.
 *
 * @return (Array<[string, string, string]>): the page, a `page:line` key, and the dedented code.
 */
function blocks(): Array<[string, string, string]> {
  const pages = DOC_DIRS.flatMap(([dir, recursive]) =>
    readdirSync(new URL(dir ? `${dir}/` : "", ROOT), { recursive })
      .map(String)
      .filter((f) => f.endsWith(".md"))
      .map((f) => (dir ? `${dir}/${f}` : f)),
  ).sort();
  return pages.flatMap((page) => {
    const text = readFileSync(new URL(page, ROOT), "utf8");
    return [...text.matchAll(BLOCK)].map((m): [string, string, string] => {
      const code = m[2]
        .split("\n")
        .map((line) => line.slice(m[1].length))
        .join("\n");
      return [page, `${page}:${text.slice(0, m.index).split("\n").length}`, code];
    });
  });
}

/**
 * List the names a block declares at its top level.
 *
 * @param file (ts.SourceFile): the parsed block.
 * @return (string[]): declared variable, function, class, and imported names.
 */
function declared(file: ts.SourceFile): string[] {
  return file.statements.flatMap((s) => {
    if (ts.isVariableStatement(s)) return s.declarationList.declarations.map((d) => d.name.getText(file));
    if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name) return [s.name.text];
    if (ts.isImportDeclaration(s) && s.importClause) {
      const { name, namedBindings } = s.importClause;
      const named =
        namedBindings && ts.isNamedImports(namedBindings) ? namedBindings.elements.map((e) => e.name.text) : [];
      return [...(name ? [name.text] : []), ...named];
    }
    return [];
  });
}

it("type-checks every TypeScript docs block", () => {
  const found = blocks();
  const dir = fileURLToPath(new URL("typescript/docs-snippets/", ROOT));
  const sources = new Map(
    found.map(([, , code], i) => [
      `${dir}block${i}.ts`,
      PRELUDE + (/\b(?:const|let) graph\b/.test(code) ? "" : GRAPH) + code,
    ]),
  );
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022,
    lib: ["lib.es2023.d.ts", "lib.es2024.string.d.ts", "lib.esnext.disposable.d.ts"],
    types: ["node"],
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    paths: {
      "@hydradb/selfgraph": [fileURLToPath(new URL("typescript/src/index.ts", ROOT))],
      "@hydradb/selfgraph/testing": [fileURLToPath(new URL("typescript/src/testing.ts", ROOT))],
    },
  };
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists, readFile } = host;
  host.fileExists = (name) => sources.has(name) || fileExists(name);
  host.readFile = (name) => sources.get(name) ?? readFile(name);
  host.getSourceFile = (name, version, ...rest) => {
    const text = sources.get(name);
    return text === undefined ? getSourceFile(name, version, ...rest) : ts.createSourceFile(name, text, version);
  };
  const program = ts.createProgram([...sources.keys()], options, host);
  const known = new Map<string, Set<string>>();
  const problems: Record<string, string[]> = {};
  found.forEach(([page, key], i) => {
    const file = program.getSourceFile(`${dir}block${i}.ts`) as ts.SourceFile;
    const carried = known.get(page) ?? new Set<string>();
    const typed = program.getSemanticDiagnostics(file).filter((d) => {
      const text = file.text.substr(d.start ?? 0, d.length ?? 0);
      if (d.code === MISSING_MODULE) return !/^["']\.\.?\//.test(text);
      return !(NAME_CODES.has(d.code) && carried.has(text));
    });
    const messages = [...program.getSyntacticDiagnostics(file), ...typed].map((d) =>
      ts.flattenDiagnosticMessageText(d.messageText, "\n"),
    );
    known.set(page, new Set([...carried, ...declared(file)]));
    if (messages.length) problems[key] = messages;
  });
  expect(problems).toEqual({});
});
