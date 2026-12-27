import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VALUE_TOO_DEEP } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { SITE_REASONS } from "./module.ts";

const dir = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(dir)
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "reasons.ts")
  .map((file) => readFileSync(join(dir, file), "utf8"))
  .join("\n");

const FROM_HELPERS: readonly string[] = [VALUE_TOO_DEEP];
const NOT_IN_DETAILS: readonly string[] = [
  "the page above is not stored",
  "a page above has no slug in this locale",
  "path",
];

function written(): string[] {
  return [...sources.replaceAll('["reason"]', "").matchAll(/\breason:(?! *\{)([^,}\n]*)/g)].flatMap((match) =>
    [...(match[1] ?? "").matchAll(/"([^"]*)"/g)].map((literal) => literal[1] ?? ""),
  );
}

describe("site/default: details.reason", () => {
  it("lists every reason the source writes", () => {
    expect(
      written().filter((reason) => !Object.hasOwn(SITE_REASONS, reason) && !NOT_IN_DETAILS.includes(reason)),
    ).toEqual([]);
  });

  it("uses every listed reason", () => {
    expect(
      Object.keys(SITE_REASONS).filter(
        (reason) => reason !== "unknown" && !FROM_HELPERS.includes(reason) && !sources.includes(`"${reason}"`),
      ),
    ).toEqual([]);
  });

  it("says for every reason what happened", () => {
    expect(Object.values(SITE_REASONS).filter((situation) => situation.length === 0)).toEqual([]);
  });
});
