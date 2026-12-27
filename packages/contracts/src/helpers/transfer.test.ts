import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isGeneratedId } from "./transfer.ts";

describe("isGeneratedId", () => {
  it("accepts a lower-case UUID only", () => {
    expect(isGeneratedId(randomUUID())).toBe(true);
    for (const value of [
      randomUUID().toUpperCase(),
      `${randomUUID()}/x`,
      `../${randomUUID()}`,
      `${randomUUID()}\0`,
      "%2f",
      "",
      42,
      null,
    ])
      expect(isGeneratedId(value)).toBe(false);
  });
});
