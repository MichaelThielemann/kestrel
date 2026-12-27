import { describe, expect, it } from "vitest";
import { failureOf } from "./outcome.ts";

describe("the failure of an entry of a job", () => {
  it("says what to do about a translation into a language the site no longer has", () => {
    const failed = failureOf({
      runId: "r",
      pipeline: "restore",
      trigger: { kind: "event", name: "restore" },
      at: 0,
      ms: 1,
      status: 409,
      outcome: "fail",
      code: "CONFLICT",
      message: "no such language",
      details: { reason: "language-removed", locale: "fr" },
    });
    expect(failed.fix).toBe(
      'add "fr" to the languages of the site and restore the translation then, or remove it from the trash',
    );
  });
});
