import { describe, expect, it } from "vitest";
import { reportUnchecked, type UncheckedRebuild } from "./context.ts";

describe("report of a rebuild without checksums", () => {
  it("words the line as a lower bound and keeps the largest count for the JSON document", () => {
    const warnings: string[] = [];
    const uncheckedRebuilds: UncheckedRebuild[] = [];
    const ctx = {
      out: { info: () => {}, warn: (line: string) => warnings.push(line), error: () => {} },
      uncheckedRebuilds,
    };
    reportUnchecked(ctx, { generation: "20261114T120000Z", unverified: 0 });
    reportUnchecked(ctx, { generation: "20261114T120000Z", unverified: 2 });
    reportUnchecked(ctx, { generation: "20261114T120000Z", unverified: 5 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("with at least 2 object(s)");
    expect(uncheckedRebuilds).toEqual([{ generation: "20261114T120000Z", count: 5 }]);
  });
});
