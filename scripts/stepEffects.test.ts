import { describe, expect, it } from "vitest";
import { descriptionOf, shippedSteps, stepKey } from "./shippedSteps.ts";

describe("step effects", { timeout: 60_000 }, () => {
  it("every step of every package declares its effect", async () => {
    const { modules, steps } = await shippedSteps();

    const unreached = modules.filter((mod) => !steps.some((step) => step.owner === mod.name)).map((mod) => mod.name);
    expect(unreached).toEqual([]);
    const undeclared = steps.filter((step) => descriptionOf(step).effect === undefined).map(stepKey);
    expect(undeclared).toEqual([]);
  });
});
