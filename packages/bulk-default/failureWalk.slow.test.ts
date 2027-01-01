import { describe, expect, it } from "vitest";
import { describeFindings } from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import { TASKS, walkJob } from "./__fixtures__/failureWalk.fixture.ts";

describe("bulk/default: each call to the database fails once in a job", () => {
  describe.each(Object.entries(TASKS))("%s", (_name, task) => {
    it.each(["refused", "kept", "dead"] as const)("is carried out and reported as it is stored: %s", async (kind) => {
      expect(describeFindings((await walkJob(task, [kind])).findings)).toEqual([]);
    });
  });
});
