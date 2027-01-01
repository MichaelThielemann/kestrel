import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeFindings, type WalkFinding } from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import type { FaultKind } from "@michaelthielemann/kestrel-contracts/testing/storeFaults";
import { SKIPPED_PART, walkImport } from "./__fixtures__/failureWalk.fixture.ts";

const realNow = Date.now.bind(Date);
let offset = 0;
const clock = { ahead: (ms: number) => void (offset += ms) };
beforeEach(() => void vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset));
afterEach(() => void vi.restoreAllMocks());

function walkOnce(kind: FaultKind) {
  let walked: Promise<{ parts: WalkFinding[]; others: WalkFinding[] }> | undefined;
  const walk = async () => {
    const { findings } = await walkImport("an earlier import", clock, [kind]);
    const calls = new Set(findings.filter(({ problem }) => problem.includes(SKIPPED_PART)).map(({ at }) => at));
    return {
      parts: findings.filter(({ at }) => calls.has(at)),
      others: findings.filter(({ at }) => !calls.has(at)),
    };
  };
  return () => (walked ??= walk());
}

describe("transfer/default: each call to a store fails once in an import over an earlier one", () => {
  describe.each(["refused", "kept"] as const)("%s", (kind) => {
    const walked = walkOnce(kind);

    it("stores what the file holds, the parts of a failed entry aside", async () => {
      expect(describeFindings((await walked()).others)).toEqual([]);
    });

    it.fails("stores the parts of an entry that failed first and was retried", async () => {
      expect(describeFindings((await walked()).parts)).toEqual([]);
    });
  });

  it("stores what the file holds: dead", async () => {
    const { parts, others } = await walkOnce("dead")();
    expect(describeFindings([...others, ...parts])).toEqual([]);
  });
});
