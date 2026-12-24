import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";
import { requireLocalStartDatabase } from "./local-start.ts";

describe("the database file of a local start", () => {
  it("is demanded by a module that keeps a copy of it elsewhere, naming the module, the file, the effect and the fix", () => {
    const file = join(tempDir("local-start-"), "site.db");
    let refusal: unknown;
    try {
      requireLocalStartDatabase(file, "store/copy");
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({
      name: "KestrelBootError",
      module: "store/copy",
      code: "local-start-without-database",
      reason: `this is a local start (KESTREL_LOCAL_START or boot({ localStart })) and there is no database at ${file}: a local start restores none, so the app would start empty, and what is saved then reaches no replica and no backup; start the deployed app without either, or put a copy of the database there for a local start`,
    });

    writeFileSync(file, "");
    expect(() => requireLocalStartDatabase(file, "store/copy")).not.toThrow();
  });
});
