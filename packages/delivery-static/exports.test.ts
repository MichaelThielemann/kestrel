import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import pkg from "./package.json" with { type: "json" };

const entries = Object.entries(pkg.exports);
const run = promisify(execFile);

describe("the subpaths of the package", () => {
  it.each(entries)(
    "%s loads on its own, whichever is imported first",
    async (_subpath, file) => {
      const { href } = new URL(file, import.meta.url);
      await expect(
        run(process.execPath, [
          "--disable-warning=ExperimentalWarning",
          "--input-type=module",
          "-e",
          `await import(${JSON.stringify(href)})`,
        ]),
      ).resolves.toMatchObject({ stderr: "" });
    },
    30_000,
  );

  it.each(["./data-format", "./search-format"] as const)("%s imports nothing, so a browser can load it", (subpath) => {
    expect(readFileSync(new URL(pkg.exports[subpath], import.meta.url), "utf8")).not.toMatch(
      /^import (?!type\b)|^export [{*]|\bimport\(/m,
    );
  });
});
