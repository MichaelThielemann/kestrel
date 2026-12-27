import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { errorData } from "./errorData.ts";
import { customFailure, failure } from "./errors.ts";
import { QUOTA_ERRNO, quotaError } from "../../../test-fixtures/quotaError.ts";

describe("errorData", () => {
  it("names the text, the causes, the code, the reason and the hint of a failure", () => {
    const denied = Object.assign(new Error("permission denied"), { name: "AccessDenied" });
    const stored = failure("TRANSIENT", 'store/disk: could not write "a.jpg": access denied', {
      cause: denied,
      details: { reason: "storage-access-denied" },
      hint: "allow writing for the account",
    });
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
    expect(
      errorData(
        failure("TRANSIENT", "outer", { cause: inner, hint: "outer hint", details: { reason: "outer-reason" } }),
      ),
    ).toMatchObject({ hint: "outer hint", reason: "outer-reason" });
    expect(errorData(failure("TRANSIENT", "outer", { cause: new Error("driver", { cause: inner }) }))).toMatchObject({
      hint: "inner hint",
      reason: "inner-reason",
    });
  });

  it("leaves out what a failure does not carry", () => {
    expect(errorData(customFailure("RENDER_FAILED", 500, "template failed", { details: { reason: 7 } }))).toEqual({
      error: "template failed",
      code: "RENDER_FAILED",
    });
  });

  it("names the text and the stack of a thrown error, with the code its text does not hold", () => {
    const locked = Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR" });
    expect(errorData(locked)).toEqual({ error: "database is locked (ERR_SQLITE_ERROR)", stack: locked.stack });
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" });
    expect(errorData(refused).error).toBe("connect ECONNREFUSED 127.0.0.1:9");
  });

  it("names a system error Node has no name for as the system does", () => {
    expect(errorData(quotaError()).error).toBe("UNKNOWN: unknown error, write (EDQUOT)");
    expect(errorData(failure("INTERNAL", "not saved", { cause: quotaError("numbered") })).cause).toBe(
      `Unknown system error ${QUOTA_ERRNO}: Unknown system error ${QUOTA_ERRNO}, write (EDQUOT)`,
    );
  });

  it("writes one stack per error of the chain, the outer one first", () => {
    const inner = new RangeError("inner");
    const outer = new Error("outer", { cause: inner });
    expect(errorData(outer)).toEqual({
      error: "outer",
      cause: "RangeError: inner",
      stack: `${outer.stack}\ncaused by: ${inner.stack}`,
    });
  });

  it("names the members of an AggregateError without a text of its own", () => {
    const members = [Object.assign(new Error("connect ::1"), { code: "ECONNREFUSED" }), new Error("connect 127.0.0.1")];
    expect(errorData(new AggregateError(members)).error).toBe("connect ::1 (ECONNREFUSED); connect 127.0.0.1");
    expect(errorData(new AggregateError(members, "events: 2 handler(s) failed")).error).toBe(
      "events: 2 handler(s) failed: connect ::1 (ECONNREFUSED); connect 127.0.0.1",
    );
  });

  it("names a thrown value that is no error by its text or its type", () => {
    expect(errorData(failure("TRANSIENT", "busy", { cause: "SQLITE_BUSY" })).cause).toBe("SQLITE_BUSY");
    expect([errorData("gone"), errorData(7), errorData(undefined), errorData(null)]).toEqual([
      { error: "gone" },
      { error: "7" },
      { error: "undefined" },
      { error: "null" },
    ]);
    expect(errorData(new Map([["a", 1]]))).toEqual({ error: "Map" });
    expect(errorData(Object.create(null))).toEqual({ error: "object" });
    expect(errorData(() => "secret")).toEqual({ error: "function" });
  });

  it("takes only a message and a code from an object that is no error, wherever it stands", () => {
    const request = {
      message: "upstream said no",
      code: "E_UPSTREAM",
      token: "s3cret",
      headers: { authorization: "Bearer s3cret" },
      hint: "s3cret",
      details: { reason: "s3cret" },
      toString: () => "s3cret",
    };
    const text = "Object: upstream said no (E_UPSTREAM)";
    expect(errorData(request)).toEqual({ error: text });
    expect(errorData({ token: "s3cret", message: { token: "s3cret" }, code: 7 })).toEqual({ error: "Object" });
    expect(errorData(failure("TRANSIENT", "not sent", { cause: request }))).toEqual({
      error: "not sent",
      cause: text,
      code: "TRANSIENT",
    });
    expect(errorData(new AggregateError([request, { token: "s3cret" }])).error).toBe(`${text}; Object`);
  });

  it("names the request id a storage answered with", () => {
    const denied = Object.assign(new Error("Access Denied"), {
      name: "AccessDenied",
      $metadata: { httpStatusCode: 403, requestId: "4442587FB7D0A2F9" },
      $response: { headers: { authorization: "s3cret" } },
    });
    expect(errorData(denied).error).toBe("Access Denied (request 4442587FB7D0A2F9)");
    expect(errorData(Object.assign(denied, { code: "E_DENIED" })).error).toBe(
      "Access Denied (E_DENIED, request 4442587FB7D0A2F9)",
    );
  });

  describe("never throws", () => {
    const thrower = () => {
      throw new Error("from the getter");
    };
    const withGetter = (target: object, ...keys: string[]): object =>
      Object.defineProperties(target, Object.fromEntries(keys.map((key) => [key, { get: thrower }])));

    it("for an error with a getter that throws, and keeps what it can read", () => {
      expect(
        errorData(withGetter(new Error("disk full"), "cause", "code", "$metadata", "details", "hint")),
      ).toMatchObject({ error: "disk full", stack: expect.stringContaining("disk full") as unknown });
      expect(errorData(withGetter(new TypeError("x"), "message", "stack"))).toEqual({ error: "TypeError" });
      expect(errorData(withGetter(new Error("x"), "message", "stack", "name"))).toEqual({ error: "Error" });
      expect(
        errorData(failure("TRANSIENT", "busy", { cause: withGetter({}, "message", "code", "cause") })),
      ).toMatchObject({ error: "busy", cause: "Object" });
    });

    it("for a proxy that refuses every question, also as a cause and as a member", () => {
      const refusing = new Proxy({}, { get: thrower, getPrototypeOf: thrower, has: thrower, ownKeys: thrower });
      expect(errorData(refusing)).toEqual({ error: "unreadable value" });
      expect(errorData(failure("TRANSIENT", "busy", { cause: refusing }))).toEqual({
        error: "busy",
        cause: "unreadable value",
        code: "TRANSIENT",
      });
      expect(errorData(new AggregateError([refusing, new Error("socket closed")])).error).toBe(
        "unreadable value; socket closed",
      );
    });

    it("for an object with its own way to print itself", () => {
      expect(errorData({ [inspect.custom]: thrower, toString: thrower, toJSON: thrower })).toEqual({ error: "Object" });
    });

    it("for an AggregateError that contains itself, many times over", () => {
      const all = new AggregateError([], "all failed");
      all.errors = [all, new Error("one"), ...Array.from({ length: 50 }, () => all)];
      const { error } = errorData(all);
      expect(error.startsWith("all failed: ")).toBe(true);
      expect(error.length).toBeLessThan(5000);
    });
  });

  it("cuts the code, the reason, the hint and the name as well", () => {
    const long = "x".repeat(200_000);
    const data = errorData(
      failure("TRANSIENT", "a", {
        cause: Object.assign(new Error("b"), { name: long, code: long, $metadata: { requestId: long } }),
        details: { reason: long },
        hint: long,
      }),
    );
    expect(JSON.stringify(data).length).toBeLessThan(60_000);
  });

  it("cuts a text and a stack of any length, and keeps the frames of the stack", () => {
    const huge = new Error("y".repeat(200_000), { cause: new Error("z".repeat(200_000)) });
    const data = errorData(huge);
    expect(data.error).toMatch(/^y{100,}… \(\d+ more characters\)$/);
    expect(data.stack).toContain("errorData.test.ts");
    expect(JSON.stringify(data).length).toBeLessThan(60_000);
  });

  it("ends at a cause that leads back to an earlier one", () => {
    const first = new Error("first");
    first.cause = new Error("second", { cause: first });
    expect(errorData(first)).toMatchObject({ error: "first", cause: "second" });
  });
});
