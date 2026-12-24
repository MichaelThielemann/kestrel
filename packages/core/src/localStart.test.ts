import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LOCAL_START_ENV, localStartRequested, requireLocalStartDatabase } from "./localStart.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

describe("the local start switch", () => {
  it("is requested only by the variable set to 1", () => {
    expect(LOCAL_START_ENV).toBe("KESTREL_LOCAL_START");
    expect(localStartRequested({ [LOCAL_START_ENV]: "1" })).toBe(true);
    for (const value of [undefined, "", "0", "true"]) expect(localStartRequested(value === undefined ? {} : { [LOCAL_START_ENV]: value })).toBe(false);
  });
});

describe("the database file of a local start", () => {
  it("is demanded by a module that keeps a copy of it elsewhere, naming the module, the file, the effect and the fix", () => {
    const file = join(tempDir("local-start-"), "site.db");
    let refusal: unknown;
    try {
      requireLocalStartDatabase("store/copy", file);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({
      name: "KestrelBootError",
      module: "store/copy",
      code: "local-start-without-database",
      reason: `KESTREL_LOCAL_START is set and there is no database at ${file}: a local start restores none, so the app would start empty, and what is saved then reaches no replica and no backup; unset KESTREL_LOCAL_START on the deployed app, or put a copy of the database there for a local start`,
    });

    writeFileSync(file, "");
    expect(() => requireLocalStartDatabase("store/copy", file)).not.toThrow();
  });
});
