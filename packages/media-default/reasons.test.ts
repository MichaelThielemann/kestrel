import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MEDIA_REASONS, PURGE_FAILURE_REASONS, TRASH_SKIP_REASONS } from "./module.ts";

const dir = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(dir)
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "reasons.ts")
  .map((file) => readFileSync(join(dir, file), "utf8"))
  .join("\n");

const NOT_IN_DETAILS: readonly string[] = [
  "location",
  "same-file",
  "text-kept",
  ...Object.keys(TRASH_SKIP_REASONS),
  ...Object.keys(PURGE_FAILURE_REASONS),
];

function written(): string[] {
  return [...sources.matchAll(/\breason:(?! *\{)([^,}\n]*)/g)].flatMap((match) =>
    [...(match[1] ?? "").matchAll(/"([^"]*)"/g)].map((literal) => literal[1] ?? ""),
  );
}

describe("media/default: details.reason", () => {
  it("lists every reason the source writes", () => {
    expect(
      written().filter((reason) => !Object.hasOwn(MEDIA_REASONS, reason) && !NOT_IN_DETAILS.includes(reason)),
    ).toEqual([]);
  });

  it("uses every listed reason", () => {
    expect(
      Object.keys(MEDIA_REASONS).filter((reason) => reason !== "unknown" && !sources.includes(`"${reason}"`)),
    ).toEqual([]);
  });

  it("says for every reason what happened", () => {
    expect(Object.values(MEDIA_REASONS).filter((situation) => situation.length === 0)).toEqual([]);
  });
});

const readme = readFileSync(join(dir, "README.md"), "utf8");

describe.each([
  ["the reasons of a skipped id", TRASH_SKIP_REASONS, ["delete_started", "not_found", "not_trashed"]],
  [
    "the reasons of an id a purge did not delete",
    PURGE_FAILURE_REASONS,
    ["delete-failed", "delete-in-progress", "not-tried"],
  ],
])("media/default: %s", (_name, list, values) => {
  it("lists them", () => {
    expect(Object.keys(list).sort()).toEqual(values);
  });

  it("uses every one of them", () => {
    expect(values.filter((value) => !sources.includes(`"${value}"`))).toEqual([]);
  });

  it("documents each with its situation", () => {
    expect(
      Object.entries(list).filter(([value, situation]) => !readme.includes(`| \`${value}\` | ${situation} |`)),
    ).toEqual([]);
  });
});
