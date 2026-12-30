import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, test } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENTRIES = ["src/index.ts", "src/mcp.ts", "src/testing.ts"];
const FLAGS = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope;
const NODE_FLAGS = ts.NodeBuilderFlags.NoTruncation | ts.NodeBuilderFlags.UseAliasDefinedOutsideCurrentScope;
const HIDDEN = ts.ModifierFlags.Private | ts.ModifierFlags.Protected;
const NAMED = ts.SymbolFlags.Class | ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias;

/**
 * Sort symbols by name, by code unit, the same on every machine.
 *
 * @param symbols (ts.Symbol[]): the symbols.
 * @return (ts.Symbol[]): a sorted copy.
 */
function sorted(symbols: ts.Symbol[]): ts.Symbol[] {
  return [...symbols].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Follow an export to what it names.
 *
 * @param checker (ts.TypeChecker): the checker.
 * @param symbol (ts.Symbol): the exported symbol.
 * @return (ts.Symbol): the symbol it stands for.
 */
function resolve(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

/**
 * Tell whether a symbol is declared in this package.
 *
 * @param symbol (ts.Symbol | undefined): the symbol.
 * @return (boolean): true when its first declaration is under src/.
 */
function ours(symbol: ts.Symbol | undefined): boolean {
  return Boolean(symbol?.declarations?.[0]?.getSourceFile().fileName.startsWith(`${ROOT}src/`));
}

/**
 * Tell whether a type is written member by member: an interface or an object type.
 *
 * @param symbol (ts.Symbol): the symbol.
 * @return (boolean): false for an alias of anything else, a function, or a constant.
 */
function hasMembers(symbol: ts.Symbol): boolean {
  const at = symbol.declarations?.[0] as ts.Node;
  return ts.isInterfaceDeclaration(at) || (ts.isTypeAliasDeclaration(at) && ts.isTypeLiteralNode(at.type));
}

/**
 * Give each type that TypeScript would print in full, such as z.infer or read-only JSON, the alias it is declared with.
 *
 * @param checker (ts.TypeChecker): the checker, before it has read any member.
 * @param aliases (ts.Symbol[]): the type aliases, the preferred ones first.
 * @return (void): nothing.
 */
function nameAliases(checker: ts.TypeChecker, aliases: ts.Symbol[]): void {
  for (const symbol of aliases) {
    const type = checker.getDeclaredTypeOfSymbol(symbol);
    const at = symbol.declarations?.[0] as ts.TypeAliasDeclaration;
    const literal = type.flags & ts.TypeFlags.Object && type.symbol?.flags & ts.SymbolFlags.TypeLiteral;
    const union = type.isUnionOrIntersection() && !(type.flags & ts.TypeFlags.Boolean);
    if (!at.typeParameters && (literal || union)) type.aliasSymbol ??= symbol;
  }
  const named = (name: string) => aliases.find((a) => a.name === name) as ts.Symbol;
  const json = checker.getDeclaredTypeOfSymbol(named("JsonValue"));
  for (const symbol of aliases) {
    const at = symbol.declarations?.[0] as ts.Node;
    for (const p of checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol))) {
      const value = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(p, at)).getStringIndexType();
      const recursive = value?.isUnion() && value.types.some((t) => t.getStringIndexType() === value);
      if (!recursive || value.aliasSymbol) continue;
      if (checker.isTypeAssignableTo(value, json) && checker.isTypeAssignableTo(json, value)) {
        value.aliasSymbol = named("DeepReadonly");
        value.aliasTypeArguments = [json];
      }
    }
  }
}

class Recorder {
  readonly named = new Set<ts.Symbol>();

  /**
   * Start a record with no named types.
   *
   * @param checker (ts.TypeChecker): the checker.
   */
  constructor(readonly checker: ts.TypeChecker) {}

  /**
   * Remember every type of this package that a printed type refers to by name.
   *
   * @param node (ts.Node | undefined): the printed type or signature.
   * @return (void): nothing.
   */
  private note(node: ts.Node | undefined): void {
    const symbol = (node as { symbol?: ts.Symbol } | undefined)?.symbol;
    if (symbol && symbol.flags & NAMED && ours(symbol)) this.named.add(symbol);
    if (node) ts.forEachChild(node, (child) => this.note(child));
  }

  /**
   * Write a type, with named types by name.
   *
   * @param type (ts.Type): the type.
   * @param flags (number): "InTypeAlias" to write what an alias stands for instead of its name.
   * @return (string): the type as text.
   */
  private type(type: ts.Type, flags = 0): string {
    this.note(this.checker.typeToTypeNode(type, undefined, NODE_FLAGS | flags));
    return this.checker.typeToString(type, undefined, FLAGS | flags);
  }

  /**
   * Write a call or constructor signature, with named types by name.
   *
   * @param signature (ts.Signature): the signature.
   * @return (string): the signature as text.
   */
  private signature(signature: ts.Signature): string {
    this.note(
      this.checker.signatureToSignatureDeclaration(signature, ts.SyntaxKind.CallSignature, undefined, NODE_FLAGS),
    );
    return this.checker.signatureToString(signature, undefined, FLAGS);
  }

  /**
   * Write the public members of a class instance, interface, or object type, one line each, without those a recorded base has as they are.
   *
   * @param type (ts.Type): the type.
   * @param at (ts.Node): where to read member types.
   * @param bases (ts.Type[]): the types of this package it extends.
   * @param kind (string): what comes before each name, "static " for what the class itself declares.
   * @return (string[]): one indented line per member, such as "  .name?: string".
   */
  private members(type: ts.Type, at: ts.Node, bases: readonly ts.Type[] = [], kind = ""): string[] {
    const inherited = new Set(bases.flatMap((base) => this.members(base, at, [], kind)));
    return this.checker
      .getPropertiesOfType(type)
      .flatMap((p) => {
        const decl = p.valueDeclaration;
        if (
          p.name === "prototype" ||
          p.name.startsWith("#") ||
          p.name.startsWith("_") ||
          (decl && ts.getCombinedModifierFlags(decl) & HIDDEN) ||
          (kind && !ours(p))
        ) {
          return [];
        }
        const optional = p.flags & ts.SymbolFlags.Optional ? "?" : "";
        return [`  ${kind}.${p.name}${optional}: ${this.type(this.checker.getTypeOfSymbolAtLocation(p, at))}`];
      })
      .filter((line) => !inherited.has(line));
  }

  /**
   * Write one name: a class with its constructor and members, a function's signatures, a type's members or body, or a constant's type.
   *
   * @param sym (ts.Symbol): the symbol.
   * @param head (string): where it comes from and its public name.
   * @return (string[]): the lines.
   */
  describe(sym: ts.Symbol, head: string): string[] {
    const at = sym.declarations?.[0] as ts.Node;
    const type = this.checker.getDeclaredTypeOfSymbol(sym);
    const bases = type.isClassOrInterface() ? this.checker.getBaseTypes(type) : [];
    const params = (at as ts.InterfaceDeclaration).typeParameters?.map((p) => p.getText()).join(", ");
    const name = params ? `${head}<${params}>` : head;
    const heritage = bases.length ? ` extends ${bases.map((b) => this.type(b)).join(", ")}` : "";
    const recorded = bases.flatMap((b) => (b.isIntersection() ? b.types : [b])).filter((b) => ours(b.symbol));
    if (sym.flags & ts.SymbolFlags.Class) {
      const value = this.checker.getTypeOfSymbolAtLocation(sym, at);
      const above = recorded.map((b) => this.checker.getTypeOfSymbolAtLocation(b.symbol, at));
      return [
        `${name}: class${heritage}`,
        ...value.getConstructSignatures().map((s) => `  new${this.signature(s)}`),
        ...this.members(value, at, above, "static "),
        ...this.members(type, at, recorded),
      ];
    }
    if (sym.flags & ts.SymbolFlags.Function) {
      const sigs = this.checker.getTypeOfSymbolAtLocation(sym, at).getCallSignatures();
      return sigs.map((s) => `${head}${this.signature(s)}`);
    }
    if (sym.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias)) {
      if (hasMembers(sym)) {
        return [`type ${name}${heritage}`, ...this.members(type, at, recorded)];
      }
      return [`type ${name} = ${this.type(type, ts.TypeFormatFlags.InTypeAlias)}`];
    }
    if (sym.flags & ts.SymbolFlags.ValueModule) {
      return [`${head}: namespace`, ...sorted(this.checker.getExportsOfModule(sym)).map((e) => `  .${e.name}`)];
    }
    return [`${head}: ${this.type(this.checker.getTypeOfSymbolAtLocation(sym, at))}`];
  }
}

/**
 * Write the public API of every package entry point, then each unexported type it refers to, every type once.
 *
 * @return (Record<string, string>): the text of each record file.
 */
function surface(): Record<string, string> {
  const config = ts.getParsedCommandLineOfConfigFile(`${ROOT}tsconfig.json`, undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: () => undefined,
  });
  const program = ts.createProgram(
    ENTRIES.map((e) => `${ROOT}${e}`),
    { ...config?.options, noEmit: true },
  );
  const checker = program.getTypeChecker();
  const modules = ENTRIES.map((entry) => {
    const file = program.getSourceFile(`${ROOT}${entry}`) as ts.SourceFile;
    const exports = sorted(checker.getExportsOfModule(checker.getSymbolAtLocation(file) as ts.Symbol));
    return { entry, exports: exports.map((e) => ({ name: e.name, sym: resolve(checker, e) })) };
  });
  const exported = new Set(modules.flatMap((m) => m.exports.map((e) => e.sym)));
  const internal = program
    .getSourceFiles()
    .filter((f) => f.fileName.startsWith(`${ROOT}src/`))
    .flatMap((f) => f.statements.filter(ts.isTypeAliasDeclaration))
    .map((d) => checker.getSymbolAtLocation(d.name) as ts.Symbol);
  nameAliases(checker, [...[...exported].filter((s) => s.flags & ts.SymbolFlags.TypeAlias), ...internal]);
  const recorder = new Recorder(checker);
  const files: Record<string, string[]> = { "api.txt": [], "api_classes.txt": [], "api_types.txt": [] };
  const write = (sym: ts.Symbol, lines: string[]) => {
    const file = sym.flags & ts.SymbolFlags.Class ? "api_classes.txt" : hasMembers(sym) ? "api_types.txt" : "api.txt";
    files[file]?.push(...lines);
  };
  for (const m of modules) for (const e of m.exports) write(e.sym, recorder.describe(e.sym, `${m.entry} ${e.name}`));
  const unexported = new Map<ts.Symbol, string[]>();
  for (const sym of recorder.named) {
    if (!exported.has(sym)) unexported.set(sym, recorder.describe(sym, `unexported ${sym.name}`));
  }
  for (const sym of sorted([...unexported.keys()])) write(sym, unexported.get(sym) ?? []);
  return Object.fromEntries(Object.entries(files).map(([name, lines]) => [name, `${lines.join("\n")}\n`]));
}

const REGENERATE = "UPDATE_API_RECORD=1 npx vitest run test/apiSurface.test.ts in typescript/";

test("the recorded public API matches every entry point", () => {
  const files = surface();
  expect(files["api_classes.txt"]).toContain("\n  static .connect: (settings");
  expect(files["api_classes.txt"]).toContain("\n  static .fromEnv: (overrides");
  for (const [name, text] of Object.entries(files)) {
    const record = `${ROOT}test/fixtures/${name}`;
    if (process.env.UPDATE_API_RECORD) writeFileSync(record, text);
    expect.soft(text, `the recorded API is stale; run ${REGENERATE}`).toBe(readFileSync(record, "utf8"));
  }
});
