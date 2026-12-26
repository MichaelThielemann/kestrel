import { validateSchema } from "@michaelthielemann/kestrel/schema";
import { describe, expect, it } from "vitest";
import { isLongerThan, LENGTH_LIMITS, SIGN_IN_NAME_MAX_LENGTH, textOfAtMost, tooLong } from "./length-limits.ts";

const EMOJI = "\u{1F600}";

describe("length limits", () => {
  it("counts a character outside the first 65536 as one, at the bound and one over it", () => {
    for (const limit of Object.values(LENGTH_LIMITS)) {
      expect(isLongerThan(EMOJI.repeat(limit), limit)).toBe(false);
      expect(isLongerThan(`${EMOJI.repeat(limit)}a`, limit)).toBe(true);
      expect(isLongerThan("a".repeat(limit), limit)).toBe(false);
      expect(isLongerThan("a".repeat(limit + 1), limit)).toBe(true);
    }
  });

  it("lets every name an account can be created with sign in", () => {
    expect(SIGN_IN_NAME_MAX_LENGTH).toBeGreaterThanOrEqual(LENGTH_LIMITS.accountName);
  });

  it("says which field is too long by how much, with the fix apart, and does not repeat the value", () => {
    const refusal = tooLong("media/default", "folder", EMOJI.repeat(1025), LENGTH_LIMITS.mediaFolder);
    expect(refusal).toMatchObject({
      code: "VALIDATION",
      status: 400,
      message: "media/default: folder has 1025 characters, more than the 1024 allowed",
      details: { reason: "too-long", field: "folder", limit: 1024 },
      hint: "shorten it to at most 1024 characters",
    });
    expect(JSON.stringify(refusal)).not.toContain(EMOJI);
  });

  it("declares the limit of a corrected text without refusing a longer one that is sent", () => {
    const schema = textOfAtMost(3);
    expect(schema).toEqual({ type: "string", "x-kestrel-max-length": 3 });
    expect(validateSchema(schema, " abc ")).toEqual([]);
  });
});
