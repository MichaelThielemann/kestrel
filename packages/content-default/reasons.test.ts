import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VALUE_TOO_LARGE } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { VALUE_TOO_DEEP } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { KEPT_REASONS } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import { LANGUAGE_REMOVED, OMISSION_REASONS } from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import { CONTENT_REASONS } from "./module.ts";

const dir = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(dir)
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "reasons.ts")
  .map((file) => readFileSync(join(dir, file), "utf8"))
  .join("\n");

const FROM_HELPERS: readonly string[] = [
  VALUE_TOO_DEEP,
  VALUE_TOO_LARGE,
  LANGUAGE_REMOVED,
  ...Object.keys(KEPT_REASONS),
  ...Object.keys(OMISSION_REASONS),
];
const NOT_IN_DETAILS: readonly string[] = ["differs", "not_found"];

function written(): string[] {
  return [...sources.matchAll(/\breason:(?! *\{)([^,}\n]*)/g)].flatMap((match) =>
    [...(match[1] ?? "").matchAll(/"([^"]*)"/g)].map((literal) => literal[1] ?? ""),
  );
}

describe("content/default: details.reason", () => {
  it("lists every reason the source writes", () => {
    expect(
      written().filter((reason) => !Object.hasOwn(CONTENT_REASONS, reason) && !NOT_IN_DETAILS.includes(reason)),
    ).toEqual([]);
  });

  it("uses every listed reason", () => {
    expect(
      Object.keys(CONTENT_REASONS).filter(
        (reason) => reason !== "unknown" && !FROM_HELPERS.includes(reason) && !sources.includes(`"${reason}"`),
      ),
    ).toEqual([]);
  });

  it("says for every reason what happened", () => {
    expect(Object.values(CONTENT_REASONS).filter((situation) => situation.length === 0)).toEqual([]);
  });

  it("has every reason in the table of the README, in the same words", () => {
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    expect(
      Object.entries(CONTENT_REASONS)
        .filter(([reason, situation]) => !readme.includes(`| \`${reason}\` | ${situation} |`))
        .map(([reason]) => reason),
    ).toEqual([]);
  });
});
