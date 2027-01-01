import { expect, it } from "vitest";
import { describeFindings } from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import { TASKS, walkJob } from "./__fixtures__/failureWalk.fixture.ts";
import { ENTRIES } from "./store.ts";

it("bulk/default: a job reports its entries as they are stored when the answer of a write to them is lost", async () => {
  const { findings, runs } = await walkJob(
    TASKS["a publication of pages"],
    ["kept"],
    ({ target }) => target === ENTRIES,
  );
  expect(describeFindings(findings)).toEqual([]);
  expect(runs).toBeGreaterThan(0);
});
