import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const SHARED_STATE = /beforeAll\(|^ {2}let /m;
/** The CI seconds of the slowest files that run whole on one shard. */
const SLOW = JSON.parse(readFileSync(join(ROOT, "test/slowFiles.json"), "utf8"));

/**
 * Every test file vitest would run, relative to the package.
 *
 * @param dir (string): the folder to walk, relative to the package.
 * @return (string[]): the sorted test file paths.
 */
function testFiles(dir = "test") {
  return readdirSync(join(ROOT, dir), { withFileTypes: true })
    .flatMap((entry) => {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return testFiles(path);
      return path.endsWith(".test.ts") ? [path] : [];
    })
    .sort();
}

/**
 * The files one shard runs. Each file's tests are dealt round robin over the shards, starting one shard later for each file;
 * a file whose tests share state set up once (a beforeAll or a suite level let) runs whole on one shard, the slowest files first and
 * each on the shard with the least to do.
 *
 * @param files (string[]): the files to spread.
 * @param index (number): the shard, from 0.
 * @param total (number): the number of shards.
 * @return (Array<{ file: string; part: string | null }>): the shard's files, with the part of each dealt file it runs.
 */
function shardFiles(files, index, total) {
  const whole = files.filter((file) => SHARED_STATE.test(readFileSync(join(ROOT, file), "utf8")));
  const seconds = (file) => SLOW[file] ?? 5;
  const load = Array(total).fill(0);
  const home = new Map();
  for (const file of whole.toSorted((a, b) => seconds(b) - seconds(a))) {
    const shard = load.indexOf(Math.min(...load));
    home.set(file, shard);
    load[shard] += seconds(file);
  }
  return files.flatMap((file, i) => {
    if (total > 1 && !whole.includes(file)) return [{ file, part: `${((index + i) % total) + 1}/${total}` }];
    return total === 1 || home.get(file) === index ? [{ file, part: null }] : [];
  });
}

const args = process.argv.slice(2);
const [index, total] = (args.includes("--shard") ? args[args.indexOf("--shard") + 1] : "1/1").split("/").map(Number);
if (!(Number.isInteger(index) && Number.isInteger(total) && index >= 1 && index <= total)) {
  throw new Error("--shard must be INDEX/TOTAL with 1 <= INDEX <= TOTAL");
}
const noStore = new Set(readFileSync(join(ROOT, "test/noStoreFiles.txt"), "utf8").split("\n").filter(Boolean));
let files = testFiles();
if (args.includes("--store-only")) files = files.filter((file) => !noStore.has(file));
if (args.includes("--python-pairs")) {
  files = files.filter((file) => readFileSync(join(ROOT, file), "utf8").includes("conformance/helpers"));
}
const mine = shardFiles(files, index - 1, total);
if (args.includes("--parts")) {
  process.stdout.write(`${JSON.stringify(Object.fromEntries(mine.filter((p) => p.part).map((p) => [p.file, p.part])))}\n`);
} else {
  process.stdout.write(`${mine.map((p) => p.file).join("\n")}\n`);
}
