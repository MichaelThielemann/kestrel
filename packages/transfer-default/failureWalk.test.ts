import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeFindings } from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import { walkImport, walkStage } from "./__fixtures__/failureWalk.fixture.ts";

const realNow = Date.now.bind(Date);
let offset = 0;
const clock = { ahead: (ms: number) => void (offset += ms) };
beforeEach(() => void vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset));
afterEach(() => void vi.restoreAllMocks());

describe("transfer/default: each call to a store fails once while a file is staged", () => {
  it.fails.each(["refused", "kept", "dead"] as const)(
    "the job is staged on a second request, or cancelled: %s",
    async (kind) => {
      expect(describeFindings((await walkStage(clock, [kind])).findings)).toEqual([]);
    },
  );
});

it("transfer/default: an import over an earlier one stores what the file holds when the process ends at a write to a page", async () => {
  const { findings, runs } = await walkImport(
    "an earlier import",
    clock,
    ["dead"],
    ({ method, target }) => method === "updateMany" && target === "pages",
  );
  expect(describeFindings(findings)).toEqual([]);
  expect(runs).toBeGreaterThan(0);
});
