import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VALUE_TOO_LARGE } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { STORAGE_REASONS } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { DELIVERY_REASONS, PUBLISH_REASONS } from "./module.ts";

const dir = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(dir)
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "reasons.ts")
  .map((file) => readFileSync(join(dir, file), "utf8"))
  .join("\n");

const FROM_HELPERS: readonly string[] = [VALUE_TOO_LARGE];
const OF_A_WITHHELD_ADDRESS: readonly string[] = ["gone", "redirected"];

function written(): string[] {
  return [
    ...sources.matchAll(
      /\b(?:reason|errorReason|staleReason):(?!\s*\{)\s*((?:[^,}\n]|\n(?=\s*[?:|&])|(?<=[?|&]\s*)\n)*)/g,
    ),
  ].flatMap((match) =>
    [...(match[1] ?? "").replace(/[=!]== "[^"]*"/g, "").matchAll(/"([^"]*)"/g)].map((literal) => literal[1] ?? ""),
  );
}

describe("delivery/static: the reasons of failed outputs", () => {
  it("lists every reason the source writes", () => {
    expect(
      written().filter(
        (reason) =>
          !Object.hasOwn(DELIVERY_REASONS, reason) && !OF_A_WITHHELD_ADDRESS.includes(reason) && reason !== "string",
      ),
    ).toEqual([]);
  });

  it("uses every listed reason that is not one of the storage", () => {
    const own = Object.keys(DELIVERY_REASONS).filter((reason) => !Object.hasOwn(STORAGE_REASONS, reason));
    expect(own.length).toBeGreaterThan(5);
    expect(own.filter((reason) => !FROM_HELPERS.includes(reason) && !written().includes(reason))).toEqual([]);
  });

  it("holds every reason of the storage with its text, except that the cause is unknown", () => {
    const { "storage-unknown": unknown, ...known } = STORAGE_REASONS;
    expect(DELIVERY_REASONS).toMatchObject(
      Object.fromEntries(Object.entries(known).map(([reason, { text }]) => [reason, text])),
    );
    expect(DELIVERY_REASONS).not.toHaveProperty("storage-unknown");
    expect(Object.values(DELIVERY_REASONS)).not.toContain(unknown.text);
  });

  it("says for every reason what happened, each in words of its own", () => {
    const situations = Object.values(DELIVERY_REASONS);
    expect(situations.filter((situation) => situation.length === 0)).toEqual([]);
    expect(new Set(situations).size).toBe(situations.length);
  });

  it("is in the README, reason by reason", () => {
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    expect(
      Object.entries({ ...DELIVERY_REASONS, ...PUBLISH_REASONS }).filter(
        ([reason, situation]) => !readme.includes(`| \`${reason}\` | ${situation} |`),
      ),
    ).toEqual([]);
  });
});
