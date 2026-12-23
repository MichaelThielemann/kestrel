import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MEDIA_REASONS } from "./module.ts";

const dir = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(dir)
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "reasons.ts")
  .map((file) => readFileSync(join(dir, file), "utf8"))
  .join("\n");

const NOT_IN_DETAILS: readonly string[] = ["location", "not_found", "not_trashed", "same-file"];

function written(): string[] {
  return [...sources.matchAll(/\breason:(?! *\{)([^,}\n]*)/g)].flatMap((match) => [...(match[1] ?? "").matchAll(/"([^"]*)"/g)].map((literal) => literal[1] ?? ""));
}

describe("media/default: details.reason", () => {
  it("lists every reason the source writes", () => {
    expect(written().filter((reason) => !Object.hasOwn(MEDIA_REASONS, reason) && !NOT_IN_DETAILS.includes(reason))).toEqual([]);
  });

  it("uses every listed reason", () => {
    expect(Object.keys(MEDIA_REASONS).filter((reason) => reason !== "unknown" && !sources.includes(`"${reason}"`))).toEqual([]);
  });

  it("says for every reason what happened", () => {
    expect(Object.values(MEDIA_REASONS).filter((situation) => situation.length === 0)).toEqual([]);
  });
});
