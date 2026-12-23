import { chmodSync, existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import config from "../vitest.config.ts";
import { removeTempDirs, tempDir } from "../test-fixtures/tempDir.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const TEST_SOURCES = ["{packages,examples,scripts}/**/*.{test,fixture}.ts", "packages/**/{test,testing,__fixtures__}/**/*.ts"];
const OWN_DIRECTORY_CALL = /(?<!actual\.)\bmkdtemp(?:Sync)?\s*\(/;

function testSources(): string[] {
  const found = globSync(TEST_SOURCES, { cwd: root, exclude: (path) => path.endsWith("node_modules") || path.endsWith("dist") });
  return found.map((path) => path.replaceAll("\\", "/")).filter((path) => path !== "scripts/tempDirs.test.ts");
}

describe("temporary directories of the tests", () => {
  it("are all made through tempDir, which removes them", () => {
    const sources = testSources();
    expect(sources.length).toBeGreaterThan(200);
    expect(sources.filter((path) => OWN_DIRECTORY_CALL.test(readFileSync(join(root, path), "utf8")))).toEqual([]);
  });

  it("are removed after every test file, whatever its tests did", () => {
    expect(config.test?.setupFiles).toContain("test-fixtures/removeTempDirs.ts");
  });

  it("are removed with their content, also below a directory without write permission", () => {
    const dir = tempDir("kestrel-temp-dirs-");
    const locked = join(dir, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "file"), "");
    chmodSync(locked, 0o500);
    removeTempDirs();
    expect(existsSync(dir)).toBe(false);
  });
});
