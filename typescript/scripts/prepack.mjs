/** Copy the skill folder and docs/errors.md into the package, on any platform npm runs on, with the links of errors.md pointing at the docs of this release. */
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const at = (path) => new URL(path, import.meta.url);
rmSync(at("../skill"), { recursive: true, force: true });
cpSync(at("../../skill"), at("../skill"), { recursive: true });
const { version } = JSON.parse(readFileSync(at("../package.json"), "utf8"));
const ref = version.includes("-dev") ? "main" : `ts-v${version}`;
const text = readFileSync(at("../../docs/errors.md"), "utf8");
writeFileSync(
  at("../errors.md"),
  text.replace(/\]\(([\w-]+\.md)/g, `](https://github.com/hydra-db/selfgraph/blob/${ref}/docs/$1`),
);
