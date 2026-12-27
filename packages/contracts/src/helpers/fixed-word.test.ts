import { describe, expect, it } from "vitest";
import { fixedWord } from "./fixed-word.ts";

describe("fixedWord", () => {
  it.each([
    "TRANSIENT",
    "MIGRATION_FAILED",
    "storage-full",
    "not_found",
    "publishedBelowLosePath",
    "E404",
    "a.b",
    "x".repeat(64),
  ])("keeps %s", (word) => {
    expect(fixedWord(word)).toBe(word);
  });

  it.each([
    ["a sentence", "the disk is full"],
    ["an address", "ann@example.com"],
    ["a path", "/srv/files"],
    ["a word that is too long", "x".repeat(65)],
    ["an empty text", ""],
    ["a trailing joint", "storage-"],
    ["a second line", "full\nx"],
    ["a number", 7],
    ["nothing", undefined],
  ])("leaves out %s", (_what, value) => {
    expect(fixedWord(value)).toBeUndefined();
  });

  it("answers a very long text at once", () => {
    const started = performance.now();
    expect(fixedWord(`${"a-".repeat(1_000_000)}!`)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(200);
  });
});
