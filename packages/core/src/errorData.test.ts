import { describe, expect, it } from "vitest";
import { errorData } from "./errorData.ts";
import { customFailure, failure } from "./errors.ts";

describe("errorData", () => {
  it("names the text, the causes, the code, the reason and the hint of a failure", () => {
    const denied = Object.assign(new Error("permission denied"), { name: "AccessDenied" });
    const stored = failure("TRANSIENT", 'store/disk: could not write "a.jpg": access denied', { cause: denied, details: { reason: "storage-access-denied" }, hint: "allow writing for the account" });
    const data = errorData(failure("TRANSIENT", "media/default: a.jpg is not stored", { cause: stored }));
    expect(data).toEqual({
      error: "media/default: a.jpg is not stored",
      cause: 'store/disk: could not write "a.jpg": access denied: AccessDenied: permission denied',
      code: "TRANSIENT",
      reason: "storage-access-denied",
      hint: "allow writing for the account",
      stack: denied.stack,
    });
  });

  it("takes the outer hint and the outer reason before those of a cause", () => {
    const inner = failure("TRANSIENT", "inner", { hint: "inner hint", details: { reason: "inner-reason" } });
    expect(errorData(failure("TRANSIENT", "outer", { cause: inner, hint: "outer hint", details: { reason: "outer-reason" } }))).toMatchObject({ hint: "outer hint", reason: "outer-reason" });
    expect(errorData(failure("TRANSIENT", "outer", { cause: new Error("driver", { cause: inner }) }))).toMatchObject({ hint: "inner hint", reason: "inner-reason" });
  });

  it("leaves out what a failure does not carry", () => {
    expect(errorData(customFailure("RENDER_FAILED", 500, "template failed", { details: { reason: 7 } }))).toEqual({ error: "template failed", code: "RENDER_FAILED" });
  });

  it("names the text and the stack of a thrown error, with the code its text does not hold", () => {
    const locked = Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR" });
    expect(errorData(locked)).toEqual({ error: "database is locked (ERR_SQLITE_ERROR)", stack: locked.stack });
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" });
    expect(errorData(refused).error).toBe("connect ECONNREFUSED 127.0.0.1:9");
  });

  it("writes one stack per error of the chain, the outer one first", () => {
    const inner = new RangeError("inner");
    const outer = new Error("outer", { cause: inner });
    expect(errorData(outer)).toEqual({ error: "outer", cause: "RangeError: inner", stack: `${outer.stack}\ncaused by: ${inner.stack}` });
  });

  it("names the members of an AggregateError without a text of its own", () => {
    const members = [Object.assign(new Error("connect ::1"), { code: "ECONNREFUSED" }), new Error("connect 127.0.0.1")];
    expect(errorData(new AggregateError(members)).error).toBe("connect ::1 (ECONNREFUSED); connect 127.0.0.1");
    expect(errorData(new AggregateError(members, "events: 2 handler(s) failed")).error).toBe("events: 2 handler(s) failed: connect ::1 (ECONNREFUSED); connect 127.0.0.1");
  });

  it("describes a cause or a thrown value that is no error in one short line", () => {
    expect(errorData(failure("TRANSIENT", "busy", { cause: "SQLITE_BUSY" })).cause).toBe("SQLITE_BUSY");
    expect(errorData("gone")).toEqual({ error: "gone" });
    const wide = errorData(failure("TRANSIENT", "busy", { cause: { status: 503, body: "x".repeat(5000) } })).cause;
    expect(wide).toContain("status: 503");
    expect(wide?.length).toBeLessThan(600);
    expect(wide).not.toContain("\n");
  });

  it("ends at a cause that leads back to an earlier one", () => {
    const first = new Error("first");
    first.cause = new Error("second", { cause: first });
    expect(errorData(first)).toMatchObject({ error: "first", cause: "second" });
  });
});
