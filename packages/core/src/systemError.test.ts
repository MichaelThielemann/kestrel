import { constants } from "node:os";
import { describe, expect, it } from "vitest";
import { systemErrorName } from "./systemError.ts";
import { QUOTA_ERRNO, quotaError } from "../../../test-fixtures/quotaError.ts";

const errorWith = (fields: Record<string, unknown>): Error => Object.assign(new Error("boom"), fields);

describe("systemErrorName", () => {
  it.each(["UNKNOWN", "numbered"] as const)("answers the name of the system for an error number Node has none for (%s)", (kind) => {
    expect(systemErrorName(quotaError(kind))).toBe("EDQUOT");
  });

  it("answers the name of the system for an error number without a code", () => {
    expect(systemErrorName(errorWith({ errno: QUOTA_ERRNO }))).toBe("EDQUOT");
  });

  it("answers nothing for an error Node named, whatever the number beside it is", () => {
    expect(systemErrorName(errorWith({ code: "ENOSPC", errno: -constants.errno.ENOSPC }))).toBeUndefined();
    expect(systemErrorName(errorWith({ code: "EACCES", errno: QUOTA_ERRNO }))).toBeUndefined();
    expect(systemErrorName(errorWith({ code: "ERR_SQLITE_ERROR", errcode: 13 }))).toBeUndefined();
  });

  it("answers nothing for a number this system does not know, and for one that is no number of a failed call", () => {
    expect(systemErrorName(errorWith({ code: "UNKNOWN", errno: -4094 }))).toBeUndefined();
    expect(systemErrorName(errorWith({ code: "UNKNOWN", errno: -QUOTA_ERRNO }))).toBeUndefined();
    expect(systemErrorName(errorWith({ code: "UNKNOWN" }))).toBeUndefined();
  });

  it("answers nothing for a value that is no system error", () => {
    expect(systemErrorName(new Error("boom"))).toBeUndefined();
    expect(systemErrorName("boom")).toBeUndefined();
    expect(systemErrorName(undefined)).toBeUndefined();
  });
});
