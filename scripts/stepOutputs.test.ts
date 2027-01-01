import { describe, expect, it } from "vitest";
import { findMissingRequired } from "../packages/core/src/schema.ts";
import { descriptionOf, shippedSteps, stepKey } from "./shippedSteps.ts";

describe("output schemas of shipped step declarations", { timeout: 60_000 }, () => {
  it("declare required wherever they declare properties, as boot() demands of the steps of a pipeline", async () => {
    const { modules, steps } = await shippedSteps();
    const covered = new Set(steps.map((step) => step.owner));
    expect(modules.filter((mod) => !covered.has(mod.name)).map((mod) => mod.name)).toEqual([]);

    const missing = steps.flatMap((step) => {
      const { output, extendsOutput, extendsItems, terminalOutput } = descriptionOf(step);
      return Object.entries({ output, extendsOutput, extendsItems, terminalOutput }).flatMap(([key, schema]) =>
        schema === undefined ? [] : findMissingRequired(schema, `$.${key}`).map((path) => `${stepKey(step)} ${path}`),
      );
    });
    expect(missing).toEqual([]);
  });
});
