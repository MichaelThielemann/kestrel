import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CONTENT_INSTANCE_STATE } from "./module.ts";

const dir = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(dir)
  .filter(
    (file) =>
      file.endsWith(".ts") &&
      !file.endsWith(".test.ts") &&
      !file.endsWith(".fixture.ts") &&
      file !== "instanceState.ts",
  )
  .map((file) => readFileSync(join(dir, file), "utf8"))
  .join("\n");

const HOLDS_MORE: readonly string[] = ["content_trash"];

describe("content/default: instance state", () => {
  it("names every table of the module that holds only instance state, and none that holds more", () => {
    const tables = new Set([...sources.matchAll(/\bconst \w+ = "(content_[a-z_]+)"/g)].map((match) => match[1]));
    expect([...Object.keys(CONTENT_INSTANCE_STATE), ...HOLDS_MORE].sort()).toEqual([...tables].sort());
  });

  it("says for every table what is in it", () => {
    expect(Object.values(CONTENT_INSTANCE_STATE).filter((what) => what.length === 0)).toEqual([]);
  });
});
