import { describe, expect, it } from "vitest";
import {
  describeFindings,
  type WalkFinding,
  type WalkReport,
} from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import type { FaultKind } from "@michaelthielemann/kestrel-contracts/testing/storeFaults";
import { LEFT_ROWS, OPERATIONS, walkDelivery } from "./__fixtures__/failureWalk.fixture.ts";

type Name = keyof typeof OPERATIONS;
const KINDS: readonly FaultKind[] = ["refused", "kept", "dead", "late"];

const LEAVES_ROWS: ReadonlyArray<readonly [Name, readonly FaultKind[]]> = [
  ["a new build", ["kept", "late"]],
  ["a mark on every page", ["kept", "late"]],
  ["a change of a page", ["kept", "dead", "late"]],
  ["a new page", []],
  ["a withdrawal of a page", ["kept", "dead", "late"]],
  ["a move of a page", ["kept", "dead", "late"]],
  ["a deletion of a page", KINDS],
  ["a move of a page whose address another one takes", ["kept", "dead", "late"]],
];
const KEEPS_A_LATE_UPLOAD: readonly Name[] = ["a move of a page", "a move of a page whose address another one takes"];

const isLeftRow = ({ problem }: WalkFinding): boolean => problem.startsWith(LEFT_ROWS);
const isLate =
  (method: string) =>
  (finding: WalkFinding): boolean =>
    finding.kind === "late" && finding.call.method === method && !isLeftRow(finding);

function once(walk: () => Promise<WalkReport>) {
  let walked: Promise<WalkReport> | undefined;
  return async (of: (finding: WalkFinding) => boolean): Promise<string[]> =>
    describeFindings((await (walked ??= walk())).findings.filter(of));
}

const red = (isRed: boolean) => (isRed ? it.fails : it);

describe("delivery/static: each call to a store fails once", () => {
  describe.each(LEAVES_ROWS)("%s", (name, leavingRows) => {
    describe.each(KINDS)("%s", (kind) => {
      const found = once(() => walkDelivery(OPERATIONS[name], [kind]));

      it("leaves the files of the published pages", async () => {
        const isKnown = (finding: WalkFinding) =>
          isLeftRow(finding) || isLate("put")(finding) || isLate("remove")(finding);
        expect(await found((finding) => !isKnown(finding))).toEqual([]);
      });

      red(leavingRows.includes(kind))("leaves no dependency set without a page", async () => {
        expect(await found(isLeftRow)).toEqual([]);
      });

      if (kind !== "late") return;

      red(KEEPS_A_LATE_UPLOAD.includes(name))("replaces a file whose upload completed late", async () => {
        expect(await found(isLate("put"))).toEqual([]);
      });

      it.fails("writes a compressed copy again that was removed late", async () => {
        expect(await found(isLate("remove"))).toEqual([]);
      });
    });
  });

  describe.each([
    ["is withdrawn", "a withdrawal of a page"],
    ["moves and another one takes its address", "a move of a page whose address another one takes"],
  ] as const)("a change of a page that then %s, with an upload that completes late", (_then, next) => {
    const found = once(() =>
      walkDelivery(OPERATIONS["a change of a page"], ["late"], {
        next: OPERATIONS[next],
        only: ({ method }) => method === "put",
      }),
    );

    it.fails("leaves the files of the published pages", async () => {
      expect(await found(({ call }) => call.target.includes("/index.html"))).toEqual([]);
    });

    it.fails("leaves the sitemap, the search index and the texts of the published pages", async () => {
      expect(await found(({ call }) => !call.target.includes("/index.html"))).toEqual([]);
    });
  });
});
