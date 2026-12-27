import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LIMIT_HINTS } from "./hints.ts";
import { TRANSFER_LIMITS } from "./module.ts";

const dir = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(dir)
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "reasons.ts" && file !== "hints.ts")
  .map((file) => readFileSync(join(dir, file), "utf8"))
  .join("\n");
const readme = readFileSync(join(dir, "README.md"), "utf8");

const written = [...sources.matchAll(/(?:\blimit: |\boverflowLimit = |`, )"(max[A-Za-z]+)"/g)].map(
  (match) => match[1] ?? "",
);

describe("transfer/default: the limits", () => {
  it("lists every limit a refusal names", () => {
    expect([...new Set(written)].sort()).toEqual(Object.keys(TRANSFER_LIMITS).sort());
  });

  it("has a fix for every limit of a file or its upload, and for no other name", () => {
    expect(Object.keys(LIMIT_HINTS).sort()).toEqual(
      Object.keys(TRANSFER_LIMITS)
        .filter((limit) => limit !== "maxOpenUploads")
        .sort(),
    );
  });

  it("documents each limit with its situation", () => {
    expect(
      Object.entries(TRANSFER_LIMITS).filter(
        ([limit, situation]) => !readme.includes(`| \`${limit}\` | ${situation} |`),
      ),
    ).toEqual([]);
  });
});
