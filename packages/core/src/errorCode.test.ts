import { constants } from "node:os";
import { describe, expect, it } from "vitest";
import { errorCodeOf } from "./errorCode.ts";
import { QUOTA_ERRNO, quotaError } from "../../../test-fixtures/quotaError.ts";

const errorWith = (fields: Record<string, unknown>): Error => Object.assign(new Error("boom"), fields);

describe("errorCodeOf", () => {
  it.each(["UNKNOWN", "numbered"] as const)(
    "answers the name of the system for an error number Node has none for (%s)",
    (kind) => {
      expect(errorCodeOf(quotaError(kind))).toBe("EDQUOT");
    },
  );

  it("answers the code of every other error, whatever the number beside it is", () => {
    expect(errorCodeOf(errorWith({ code: "ENOSPC", errno: -constants.errno.ENOSPC }))).toBe("ENOSPC");
    expect(errorCodeOf(errorWith({ code: "EACCES", errno: QUOTA_ERRNO }))).toBe("EACCES");
    expect(errorCodeOf(errorWith({ code: "ERR_SQLITE_ERROR", errcode: 13 }))).toBe("ERR_SQLITE_ERROR");
    expect(errorCodeOf(errorWith({ code: "UNKNOWN_ERROR", errno: QUOTA_ERRNO }))).toBe("UNKNOWN_ERROR");
  });

  it("answers the code for a number this system does not know, and for one that is no number of a failed call", () => {
    expect(errorCodeOf(errorWith({ code: "UNKNOWN", errno: -4094 }))).toBe("UNKNOWN");
    expect(errorCodeOf(errorWith({ code: "UNKNOWN", errno: -QUOTA_ERRNO }))).toBe("UNKNOWN");
    expect(errorCodeOf(errorWith({ code: "UNKNOWN" }))).toBe("UNKNOWN");
  });

  it("answers nothing for a value without a code, also with an error number", () => {
    expect(errorCodeOf(errorWith({ errno: QUOTA_ERRNO }))).toBeUndefined();
    expect(errorCodeOf(errorWith({ code: 5 }))).toBeUndefined();
    expect(errorCodeOf(new Error("boom"))).toBeUndefined();
    expect(errorCodeOf("boom")).toBeUndefined();
    expect(errorCodeOf(undefined)).toBeUndefined();
  });
});
