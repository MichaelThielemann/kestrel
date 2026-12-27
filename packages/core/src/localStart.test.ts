import { describe, expect, it } from "vitest";
import { LOCAL_START_ENV, localStartRequested } from "./localStart.ts";

describe("the local start switch", () => {
  it("is requested only by the variable set to 1", () => {
    expect(LOCAL_START_ENV).toBe("KESTREL_LOCAL_START");
    expect(localStartRequested({ [LOCAL_START_ENV]: "1" })).toBe(true);
    for (const value of [undefined, "", "0", "true"])
      expect(localStartRequested(value === undefined ? {} : { [LOCAL_START_ENV]: value })).toBe(false);
  });
});
