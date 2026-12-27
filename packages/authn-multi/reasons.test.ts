import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AUTHN_REASONS } from "./module.ts";

const dir = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(dir)
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "reasons.ts")
  .map((file) => readFileSync(join(dir, file), "utf8"))
  .join("\n");

const NOT_IN_DETAILS: readonly string[] = ["differs"];
const BY_HELPER: Readonly<Record<string, string>> = {
  "too-long": "tooLong(",
  "account-beyond-rights": "refusedAccountChange(",
  "role-beyond-rights": "roleBeyondRights(",
};

function written(): string[] {
  return [...sources.matchAll(/\breason:(?! *\{)([^,}\n]*)/g)].flatMap((match) =>
    [...(match[1] ?? "").matchAll(/"([^"]*)"/g)].map((literal) => literal[1] ?? ""),
  );
}

describe("authn/multi: details.reason", () => {
  it("lists every reason the source writes", () => {
    expect(
      written().filter((reason) => !Object.hasOwn(AUTHN_REASONS, reason) && !NOT_IN_DETAILS.includes(reason)),
    ).toEqual([]);
  });

  it("uses every listed reason", () => {
    expect(
      Object.keys(AUTHN_REASONS).filter(
        (reason) =>
          reason !== "unknown" &&
          !sources.includes(`"${reason}"`) &&
          !sources.includes(BY_HELPER[reason] ?? `"${reason}"`),
      ),
    ).toEqual([]);
  });

  it("says for every reason what happened", () => {
    expect(Object.values(AUTHN_REASONS).filter((situation) => situation.length === 0)).toEqual([]);
  });
});
