import { describe, expect, it } from "vitest";
import { FIELD_SCHEMA } from "../packages/contracts/src/helpers/content-schema.ts";
import { findNestedRepetition } from "../packages/core/src/testing/nestedRepetition.ts";
import { descriptionOf, shippedSteps, stepKey } from "./shippedSteps.ts";

interface Declared {
  at: string;
  pattern: string;
  maxLength: unknown;
}

function collect(value: unknown, at: string, found: Declared[]): void {
  if (typeof value !== "object" || value === null) return;
  if ("pattern" in value && typeof value.pattern === "string")
    found.push({ at, pattern: value.pattern, maxLength: "maxLength" in value ? value.maxLength : undefined });
  for (const [key, child] of Object.entries(value)) collect(child, `${at}.${key}`, found);
}

describe("patterns of shipped step declarations", { timeout: 60_000 }, () => {
  it("bounds every pattern with maxLength and nests no repetition", async () => {
    const found: Declared[] = [];
    for (const step of (await shippedSteps()).steps) {
      const { input, query, output, extendsOutput, extendsItems, terminalOutput } = descriptionOf(step);
      collect({ input, query, output, extendsOutput, extendsItems, terminalOutput }, stepKey(step), found);
    }
    collect(FIELD_SCHEMA, "contracts FIELD_SCHEMA", found);

    expect(found.map((d) => d.pattern)).toEqual(
      expect.arrayContaining([FIELD_SCHEMA.slug["pattern"], "^[0-9a-f]{64}$", "^(0|[1-9][0-9]{0,8})$"]),
    );
    expect(found.filter((d) => typeof d.maxLength !== "number").map((d) => `${d.at} ${d.pattern}`)).toEqual([]);
    expect(
      found.filter((d) => findNestedRepetition(d.pattern) !== undefined).map((d) => `${d.at} ${d.pattern}`),
    ).toEqual([]);
  });
});
