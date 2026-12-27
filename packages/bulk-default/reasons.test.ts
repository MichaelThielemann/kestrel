import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BULK_ENTRY_REASONS, BULK_REQUEST_REASONS, BULK_STOP_CODES } from "./module.ts";

const dir = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(dir)
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "reasons.ts")
  .map((file) => readFileSync(join(dir, file), "utf8"))
  .join("\n");
const literals = (pattern: RegExp): string[] =>
  [...new Set([...sources.matchAll(pattern)].map((match) => match[1] ?? ""))].sort();

describe("the reasons of bulk/default", () => {
  it("are those the source refuses a request with", () => {
    const refused = [...literals(/\brefuse\(\s*"[A-Z]+",\s*"([^"]+)"/g), ...literals(/\bcode: "(local-start)"/g)];
    expect(refused.sort()).toEqual(Object.keys(BULK_REQUEST_REASONS).sort());
  });

  it("are those the source stops a job with", () => {
    expect(literals(/\bcode: "([a-z]+-(?:blocked|withdrawn|gone))"/g)).toEqual(Object.keys(BULK_STOP_CODES).sort());
  });

  it("are those the source gives an entry", () => {
    expect(literals(/\bBulkEntryReason = "([^"]+)"/g)).toEqual(Object.keys(BULK_ENTRY_REASONS).sort());
  });

  it("are named by the descriptions of the steps that answer them", () => {
    const described = new Set(literals(/`([a-z]+(?:-[a-z]+)*)`/g));
    expect(Object.keys(BULK_REQUEST_REASONS).filter((reason) => !described.has(reason))).toEqual([]);
  });

  it("each go with a fix", () => {
    const refusals = [
      ...sources.matchAll(/\brefuse\(\s*("[A-Z]+",\s*"[^"]+",\s*(?:`[^`]*`|"[^"]*"),\s*(?:"[^"]*"|'[^']*'|hint))/g),
    ];
    expect(refusals).toHaveLength([...sources.matchAll(/\brefuse\(\s*"/g)].length);
  });
});
