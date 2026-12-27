import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeUnsetEnv, mergeUnsetEnv, recordEnvReads, startEnvRecording } from "./envReads.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

let dir: string;
let counter = 0;
beforeEach(async () => {
  dir = tempDir("kestrel-env-reads-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function write(file: string, source: string): Promise<string> {
  const path = join(dir, file);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, source);
  return path;
}

function load(file: string): Promise<unknown> {
  counter += 1;
  return import(`${pathToFileURL(file).href}?run=${counter}`);
}

describe("recording the unset environment variables a project reads while it loads", () => {
  it("names a variable probed with Object.hasOwn and hasOwnProperty, and not one that is set", async () => {
    process.env.ENVREADS_OWN_SET = "1";
    const config = await write(
      "kestrel.config.ts",
      [
        'export default { a: Object.hasOwn(process.env, "ENVREADS_OWN_MISSING"), b: process.env.hasOwnProperty("ENVREADS_OWN_MISSING_TOO"), c: Object.hasOwn(process.env, "ENVREADS_OWN_SET") };',
      ].join("\n"),
    );
    try {
      const { unset } = await recordEnvReads(dir, () => load(config));
      expect(unset).toEqual([
        { name: "ENVREADS_OWN_MISSING", files: ["kestrel.config.ts"] },
        { name: "ENVREADS_OWN_MISSING_TOO", files: ["kestrel.config.ts"] },
      ]);
    } finally {
      delete process.env.ENVREADS_OWN_SET;
    }
  });

  it("names a variable read through a property, a bracket, a destructuring and a spread, once and sorted, with its file", async () => {
    const config = await write(
      "kestrel.config.ts",
      [
        "const { ENVREADS_C } = process.env;",
        'const b = process.env["ENVREADS_B"];',
        "const a = process.env.ENVREADS_A;",
        "const again = process.env.ENVREADS_A;",
        "const s = { ...(process.env.ENVREADS_D ? { d: 1 } : {}) };",
        "export default { a, again, b, c: ENVREADS_C, s };",
      ].join("\n"),
    );
    const { unset } = await recordEnvReads(dir, () => load(config));
    expect(unset).toEqual([
      { name: "ENVREADS_A", files: ["kestrel.config.ts"] },
      { name: "ENVREADS_B", files: ["kestrel.config.ts"] },
      { name: "ENVREADS_C", files: ["kestrel.config.ts"] },
      { name: "ENVREADS_D", files: ["kestrel.config.ts"] },
    ]);
  });

  it("counts an in-operator test, and never a variable that has a value, an empty one included", async () => {
    process.env.ENVREADS_SET = "value";
    process.env.ENVREADS_EMPTY = "";
    try {
      const config = await write(
        "kestrel.config.ts",
        [
          'export default { a: process.env.ENVREADS_SET, b: process.env.ENVREADS_EMPTY, c: "ENVREADS_PROBED" in process.env };',
        ].join("\n"),
      );
      const { unset } = await recordEnvReads(dir, () => load(config));
      expect(unset).toEqual([{ name: "ENVREADS_PROBED", files: ["kestrel.config.ts"] }]);
    } finally {
      delete process.env.ENVREADS_SET;
      delete process.env.ENVREADS_EMPTY;
    }
  });

  it("names the project-local file an import reads in, not the file that imports it", async () => {
    const config = await write(
      "kestrel.config.ts",
      'import { origin } from "./lib/origin.ts";\nexport default { origin };',
    );
    await write("lib/origin.ts", "export const origin = process.env.ENVREADS_IMPORTED ?? 'x';");
    const { unset } = await recordEnvReads(dir, () => load(config));
    expect(unset).toEqual([{ name: "ENVREADS_IMPORTED", files: ["lib/origin.ts"] }]);
  });

  it("lists every file that reads the same variable, sorted", async () => {
    const config = await write(
      "kestrel.config.ts",
      'import "./lib/b.ts";\nimport "./lib/a.ts";\nexport default { v: process.env.ENVREADS_SHARED };',
    );
    await write("lib/a.ts", "export const a = process.env.ENVREADS_SHARED;");
    await write("lib/b.ts", "export const b = process.env.ENVREADS_SHARED;");
    const { unset } = await recordEnvReads(dir, () => load(config));
    expect(unset).toEqual([{ name: "ENVREADS_SHARED", files: ["kestrel.config.ts", "lib/a.ts", "lib/b.ts"] }]);
  });

  it("ignores a read from a file below node_modules, also when the project file imports it", async () => {
    const config = await write(
      "kestrel.config.ts",
      'import { value } from "./node_modules/dep/index.mjs";\nexport default { value };',
    );
    await write("node_modules/dep/index.mjs", "export const value = process.env.ENVREADS_DEPENDENCY;");
    const { unset } = await recordEnvReads(dir, () => load(config));
    expect(unset).toEqual([]);
  });

  it("ignores a read from a file outside the project root", async () => {
    const outside = tempDir("kestrel-env-reads-outside-");
    try {
      const file = join(outside, "lib.mjs");
      await writeFile(file, "export const value = process.env.ENVREADS_OUTSIDE;");
      const config = await write(
        "kestrel.config.ts",
        `import { value } from ${JSON.stringify(pathToFileURL(file).href)};\nexport default { value };`,
      );
      const { unset } = await recordEnvReads(dir, () => load(config));
      expect(unset).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("puts the original process.env object back after a load, and also when the load throws", async () => {
    const original = process.env;
    const config = await write(
      "kestrel.config.ts",
      'void process.env.ENVREADS_BEFORE_THROW;\nthrow new Error("config broke");',
    );
    await expect(recordEnvReads(dir, () => load(config))).rejects.toThrow("config broke");
    expect(process.env).toBe(original);
    const ok = await recordEnvReads(dir, async () => process.env === original);
    expect(ok.value).toBe(false);
    expect(process.env).toBe(original);
  });

  it("keeps recording across overlapping recordings and restores process.env after the last one ends", async () => {
    const original = process.env;
    const outer = startEnvRecording(dir);
    const inner = startEnvRecording(dir);
    const config = await write("kestrel.config.ts", "export default { v: process.env.ENVREADS_NESTED };");
    await load(config);
    expect(inner.stop()).toEqual([{ name: "ENVREADS_NESTED", files: ["kestrel.config.ts"] }]);
    expect(process.env).not.toBe(original);
    expect(outer.stop()).toEqual([{ name: "ENVREADS_NESTED", files: ["kestrel.config.ts"] }]);
    expect(process.env).toBe(original);
    expect(outer.stop()).toEqual([{ name: "ENVREADS_NESTED", files: ["kestrel.config.ts"] }]);
  });

  it("leaves reads, writes and deletes of process.env working while it records", async () => {
    const recording = startEnvRecording(dir);
    try {
      process.env.ENVREADS_WRITTEN = "yes";
      expect(process.env.ENVREADS_WRITTEN).toBe("yes");
      expect(Object.keys(process.env)).toContain("ENVREADS_WRITTEN");
      delete process.env.ENVREADS_WRITTEN;
      expect(process.env.ENVREADS_WRITTEN).toBeUndefined();
    } finally {
      recording.stop();
    }
    expect(process.env.ENVREADS_WRITTEN).toBeUndefined();
  });

  it("merges reads of several loads into one sorted entry per name", () => {
    expect(
      mergeUnsetEnv([{ name: "B", files: ["x.ts"] }], undefined, [
        { name: "A", files: ["y.ts"] },
        { name: "B", files: ["a.ts", "x.ts"] },
      ]),
    ).toEqual([
      { name: "A", files: ["y.ts"] },
      { name: "B", files: ["a.ts", "x.ts"] },
    ]);
  });

  it("words the warning with each name and its files", () => {
    const text = describeUnsetEnv([
      { name: "A", files: ["kestrel.config.ts"] },
      { name: "B", files: ["lib/x.ts", "kestrel.config.ts"] },
    ]);
    expect(text).toContain("A (kestrel.config.ts), B (lib/x.ts, kestrel.config.ts)");
    expect(text).toContain("holds only for this assignment of the variables");
  });
});
