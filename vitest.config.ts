import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/*.contract.test.ts", "**/*.slow.test.ts", "**/.*/**", "test-fixtures/**"],
    globalSetup: ["scripts/objectBinding.globalSetup.ts"],
    setupFiles: ["test-fixtures/removeTempDirs.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    execArgv: ["--disable-warning=ExperimentalWarning"],
    server: { deps: { external: [/^node:sqlite$/] } },
  },
});
