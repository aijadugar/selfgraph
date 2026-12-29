import csharp from "../../../src/selfgraph/code/queries/c_sharp.scm";
import cpp from "../../../src/selfgraph/code/queries/cpp.scm";
import ecmascript from "../../../src/selfgraph/code/queries/ecmascript.scm";
import emitters from "../../../src/selfgraph/code/queries/emitters.scm";
import go from "../../../src/selfgraph/code/queries/go.scm";
import java from "../../../src/selfgraph/code/queries/java.scm";
import javascript from "../../../src/selfgraph/code/queries/javascript.scm";
import julia from "../../../src/selfgraph/code/queries/julia.scm";
import kotlin from "../../../src/selfgraph/code/queries/kotlin.scm";
import lua from "../../../src/selfgraph/code/queries/lua.scm";
import php from "../../../src/selfgraph/code/queries/php.scm";
import pointers from "../../../src/selfgraph/code/queries/pointers.scm";
import pointersCpp from "../../../src/selfgraph/code/queries/pointers_cpp.scm";
import python from "../../../src/selfgraph/code/queries/python.scm";
import ruby from "../../../src/selfgraph/code/queries/ruby.scm";
import rust from "../../../src/selfgraph/code/queries/rust.scm";
import scala from "../../../src/selfgraph/code/queries/scala.scm";
import typescript from "../../../src/selfgraph/code/queries/typescript.scm";

export const QUERIES: Readonly<Record<string, string>> = {
  c_sharp: csharp,
  cpp: cpp,
  ecmascript: ecmascript,
  emitters: emitters,
  go: go,
  java: java,
  javascript: javascript,
  julia: julia,
  kotlin: kotlin,
  lua: lua,
  php: php,
  pointers: pointers,
  pointers_cpp: pointersCpp,
  python: python,
  ruby: ruby,
  rust: rust,
  scala: scala,
  typescript: typescript,
};
