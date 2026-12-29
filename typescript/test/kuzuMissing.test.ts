import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, expect, it } from "vitest";
import { buildCli, runCli, tempDir } from "./helpers.js";

beforeAll(buildCli);

it("names npm install and install when the kuzu package is missing", () => {
  const hooks = pathToFileURL(join(import.meta.dirname, "fixtures/missingPackage.mjs")).href;
  const res = runCli(["--store", "kuzu", "--uri", join(tempDir("sg-no-kuzu-"), "g.kuzu"), "entity", "list"], {
    env: { NODE_OPTIONS: `--import ${hooks}`, SG_MISSING_PACKAGE: "kuzu" },
  });
  expect([res.code, res.err.split("\n")[0]]).toEqual([
    1,
    "error[missing_package]: the 'kuzu' package is required for KuzuStore; npm install kuzu, or rerun selfgraph install. " +
      "Bun and pnpm block its install script by default: allow it with bun pm trust kuzu, or pnpm approve-builds",
  ]);
});
