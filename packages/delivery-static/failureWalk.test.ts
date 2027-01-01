import { expect, it } from "vitest";
import { describeFindings } from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import { LEFT_ROWS, OPERATIONS, walkDelivery } from "./__fixtures__/failureWalk.fixture.ts";

it.each(["refused", "dead"] as const)(
  "delivery/static: a withdrawal of a page leaves the files of the published pages when one change of a file fails: %s",
  async (kind) => {
    const { findings } = await walkDelivery(OPERATIONS["a withdrawal of a page"], [kind], {
      only: ({ method }) => method === "put" || method === "remove",
    });
    expect(describeFindings(findings.filter(({ problem }) => !problem.startsWith(LEFT_ROWS)))).toEqual([]);
  },
);
