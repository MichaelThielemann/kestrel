import { describe, expect, it } from "vitest";
import { customFailure, failure } from "../errors.ts";
import { causedOutsideEntry } from "./entry-failure.ts";

describe("causedOutsideEntry", () => {
  it("holds for a TRANSIENT failure, whether the same call can succeed later or not and whether it names a reason or not", () => {
    expect(causedOutsideEntry(failure("TRANSIENT", "database is busy"))).toBe(true);
    expect(causedOutsideEntry(customFailure("TRANSIENT", 503, "access denied", { retryable: false }))).toBe(true);
  });

  it("holds for every other failure that a retry can heal", () => {
    expect(causedOutsideEntry(failure("RATE_LIMITED", "too many requests"))).toBe(true);
  });

  it("does not hold for a failure of the entry itself", () => {
    for (const code of ["VALIDATION", "NOT_FOUND", "CONFLICT", "INTERNAL"] as const) expect(causedOutsideEntry(failure(code, "entry"))).toBe(false);
  });
});
