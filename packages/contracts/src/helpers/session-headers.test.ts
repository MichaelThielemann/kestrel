import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as session from "./session.ts";
import { ACCOUNT_HEADER, accountHeaderValue, BACKGROUND_HEADER, OTHER_ACCOUNT_REASON } from "./session-headers.ts";

describe("session header names", () => {
  it("names the two request headers and the reason, and encodes an account id", () => {
    expect(BACKGROUND_HEADER).toBe("x-kestrel-background");
    expect(ACCOUNT_HEADER).toBe("x-kestrel-account");
    expect(OTHER_ACCOUNT_REASON).toBe("otherAccount");
    expect(accountHeaderValue("anna müller")).toBe("anna%20m%C3%BCller");
  });

  it("is what helpers/session exports under the same names", () => {
    expect(session.BACKGROUND_HEADER).toBe(BACKGROUND_HEADER);
    expect(session.ACCOUNT_HEADER).toBe(ACCOUNT_HEADER);
    expect(session.OTHER_ACCOUNT_REASON).toBe(OTHER_ACCOUNT_REASON);
    expect(session.accountHeaderValue).toBe(accountHeaderValue);
  });

  it("has no imports, so a browser bundle can use it", () => {
    const source = readFileSync(new URL("./session-headers.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/\bimport\b/);
    expect(source).not.toMatch(/^\s*export\b[^;]*\bfrom\b/m);
    expect(source).not.toMatch(/\bnode:/);
    expect(source).not.toMatch(/\brequire\(/);
  });
});
