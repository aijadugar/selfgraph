/** Copy the skill folder and docs/errors.md into the package, on any platform npm runs on. */
import { copyFileSync, cpSync, rmSync } from "node:fs";

const at = (path) => new URL(path, import.meta.url);
rmSync(at("../skill"), { recursive: true, force: true });
cpSync(at("../../skill"), at("../skill"), { recursive: true });
copyFileSync(at("../../docs/errors.md"), at("../errors.md"));
