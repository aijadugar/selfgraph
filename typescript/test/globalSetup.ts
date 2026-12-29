import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Build the shipped entry points before any test worker starts. */
export default function setup(): void {
  if (!process.env.SELFGRAPH_PY)
    console.warn(
      "SELFGRAPH_PY is not set, so the conformance tests skip; set it to a Python with this checkout installed",
    );
  if (process.env.SELFGRAPH_TEST_PREBUILT === "1") return;
  const options = { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: "inherit" as const };
  const build =
    process.platform === "win32"
      ? spawnSync("npm run build", { ...options, shell: true })
      : spawnSync("npm", ["run", "build"], options);
  if (build.status !== 0) throw new Error(`tsup build failed with status ${build.status}`);
}
