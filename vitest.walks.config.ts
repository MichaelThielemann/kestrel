import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/*.slow.test.ts"],
    exclude: ["**/node_modules/**", "**/.*/**"],
    setupFiles: ["test-fixtures/removeTempDirs.ts"],
    testTimeout: 1_800_000,
    hookTimeout: 30_000,
    execArgv: ["--disable-warning=ExperimentalWarning"],
    server: { deps: { external: [/^node:sqlite$/] } },
  },
});
