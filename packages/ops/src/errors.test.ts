import { failure } from "@michaelthielemann/kestrel/errors";
import { describe, expect, it } from "vitest";
import { describeFailure, messageOf, notesOf, OpsError } from "./errors.ts";
import { quotaError } from "../../../test-fixtures/quotaError.ts";

const overQuota = quotaError();

describe("OpsError", () => {
  it("keeps the fix, the program output and the cause beside the message", () => {
    const cause = new Error("socket hang up");
    const error = new OpsError("the droplet is not uploaded", 1, "stage", {
      hint: "stage it again",
      output: "FAILED",
      cause,
      backupId: "b1",
    });
    expect(error).toMatchObject({
      message: "the droplet is not uploaded",
      exitCode: 1,
      element: "stage",
      hint: "stage it again",
      output: "FAILED",
      backupId: "b1",
      cause,
    });
    expect(new OpsError("plain", 2, "x", "b2")).toMatchObject({ backupId: "b2", hint: undefined, output: undefined });
  });
});

describe("notesOf", () => {
  it("finds the first hint and output along the cause chain", () => {
    const platform = new OpsError("the platform refused", 1, undefined, {
      hint: "sign in again",
      output: "not logged in",
    });
    expect(
      notesOf(
        new OpsError("starting the app failed", 1, undefined, { cause: new Error("wrapped", { cause: platform }) }),
      ),
    ).toEqual({ hint: "sign in again", output: "not logged in" });
    expect(notesOf(failure("CONFLICT", "taken", { hint: "choose another name" }))).toEqual({
      hint: "choose another name",
    });
    expect(notesOf(new Error("plain"))).toEqual({});
    expect(notesOf("text")).toEqual({});
  });

  it("names the fix of a full disk for a system error and an SQLite error, and guesses none for other system errors", () => {
    expect(notesOf(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }))).toEqual({
      hint: "free space on this machine, or raise its quota",
    });
    expect(
      notesOf(
        new Error("rebuilding failed", {
          cause: Object.assign(new Error("database or disk is full"), { errcode: 13 }),
        }),
      ),
    ).toEqual({ hint: "free space on this machine, or raise its quota" });
    expect(notesOf(new Error("rebuilding failed", { cause: overQuota }))).toEqual({
      hint: "free space on this machine, or raise its quota",
    });
    expect(notesOf(Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }))).toEqual({});
  });

  it("ends on a cause chain that leads back to itself", () => {
    const error = new Error("a");
    error.cause = error;
    expect(notesOf(error)).toEqual({});
  });
});

describe("messageOf", () => {
  it("reads an error object of the core and names an error without a message by its code or its name", () => {
    expect(messageOf(failure("TRANSIENT", "the replica is not reachable"))).toBe("the replica is not reachable");
    expect(messageOf(Object.assign(new AggregateError([], ""), { code: "ECONNREFUSED" }))).toBe("ECONNREFUSED");
    expect(messageOf(new RangeError(""))).toBe("RangeError");
    expect(messageOf(new Error("plain"))).toBe("plain");
    expect(messageOf("text")).toBe("text");
    expect(messageOf(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }))).toBe(
      "ENOSPC: no space left on device, write",
    );
  });

  it("names the cause of an exhausted quota, for which Node has no name", () => {
    expect(messageOf(overQuota)).toBe("no space left (UNKNOWN: unknown error, write)");
  });
});

describe("describeFailure", () => {
  it("keeps what the tool wrote itself and names the cause of anything else as far as it is known", () => {
    expect(describeFailure(new OpsError("nothing to restore"), "restore")).toBe("nothing to restore");
    expect(
      describeFailure(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }), "restore"),
    ).toBe("restore failed: no space left (ENOSPC: no space left on device)");
    expect(
      describeFailure(
        Object.assign(new Error("ENOENT: no such file or directory, open 'answers.json'"), { code: "ENOENT" }),
      ),
    ).toBe("no such file or folder (ENOENT: no such file or directory, open 'answers.json')");
    expect(describeFailure(overQuota, "restore")).toBe("restore failed: no space left (UNKNOWN: unknown error, write)");
    expect(describeFailure(new TypeError("x is not a function"))).toBe(
      "cause unknown (TypeError: x is not a function)",
    );
  });
});
