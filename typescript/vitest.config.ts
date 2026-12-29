import { availableParallelism } from "node:os";

import { defineConfig, type Plugin } from "vitest/config";
import type { Reporter, TestCase } from "vitest/node";

export const scmText: Plugin = {
  name: "scm-text",
  transform(code: string, id: string) {
    return id.endsWith(".scm") ? { code: `export default ${JSON.stringify(code)};`, map: null } : null;
  },
};

export const retriedPasses: Reporter = {
  /**
   * Name a test that passed only on a retry, so a flaky test does not look green.
   *
   * @param testCase (TestCase): the finished test.
   * @return (void): nothing.
   */
  onTestCaseResult(testCase: TestCase): void {
    if (testCase.diagnostic()?.flaky)
      console.warn(`passed only on a retry: ${testCase.module.moduleId} > ${testCase.fullName}`);
  },
};

export default defineConfig({
  plugins: [scmText],
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    retry: 2,
    reporters: ["default", retriedPasses],
    fileParallelism: true,
    pool: "forks",
    maxWorkers: Math.min(4, availableParallelism()),
    isolate: true,
    globalSetup: ["./test/globalSetup.ts"],
    setupFiles: ["./test/ownDatabase.ts", "./test/testParts.ts"],
    env: { DO_NOT_TRACK: "1" },
  },
});
