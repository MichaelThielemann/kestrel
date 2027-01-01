import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  describeFindings,
  type WalkFinding,
  type WalkReport,
} from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import { STUCK, walkImport, walkStage } from "./__fixtures__/failureWalk.fixture.ts";

const realNow = Date.now.bind(Date);
let offset = 0;
const clock = { ahead: (ms: number) => void (offset += ms) };
beforeEach(() => void vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset));
afterEach(() => void vi.restoreAllMocks());

describe("transfer/default: each call to a store fails once while a file is staged", () => {
  describe.each(["refused", "kept", "dead"] as const)("%s", (kind) => {
    let walked: Promise<WalkReport> | undefined;
    const found = async (of: (finding: WalkFinding) => boolean) =>
      describeFindings((await (walked ??= walkStage(clock, [kind]))).findings.filter(of));
    const isStuck = ({ problem }: WalkFinding) => problem === STUCK;

    it("leaves nothing else wrong", async () => {
      expect(await found((finding) => !isStuck(finding))).toEqual([]);
    });

    it.fails("the job is staged on a second request, or cancelled", async () => {
      expect(await found(isStuck)).toEqual([]);
    });
  });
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
