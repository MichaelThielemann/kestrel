import { describe, expect, it } from "vitest";
import { CORRECTIONS_LIMIT, PATH_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import type { TransferReportLine } from "@michaelthielemann/kestrel-contracts/transferContext";
import { withLines } from "./entryRun.ts";

const corrected = (field: string, count: number): TransferReportLine[] =>
  Array.from({ length: count }, (_, i) => ({
    reason: "corrected",
    document: "p1",
    field,
    value: `${i} `,
    written: String(i),
  }));
const more = (total: number): TransferReportLine => ({
  reason: "corrected-more",
  document: "p1",
  value: `${total} corrected values`,
});
const kept: TransferReportLine = {
  reason: "state-not-kept",
  document: "p1",
  field: "status",
  value: "draft",
  written: "live",
};
const data = { title: " t", rules: [], tags: [] };

describe("transfer/default: the notes of an entry on corrected values", () => {
  it("are the first ones in the order of the file and the last number, whatever the order of the steps", () => {
    const { notes } = withLines({ notes: null, data }, [
      ...corrected("tags", 3),
      ...corrected("rules", CORRECTIONS_LIMIT),
      more(CORRECTIONS_LIMIT + 3),
      kept,
      ...corrected("title", 1),
      more(CORRECTIONS_LIMIT + 4),
    ]);
    expect(notes).toEqual([
      kept,
      ...corrected("title", 1),
      ...corrected("rules", CORRECTIONS_LIMIT - 1),
      more(CORRECTIONS_LIMIT + 4),
    ]);
  });

  it("are one per place, with the value of the file from the first and the rest from the last", () => {
    const at = (path: string, line: Partial<TransferReportLine> & Record<string, unknown>) => ({
      reason: "corrected",
      document: "p1",
      field: "rules",
      path,
      ...line,
    });
    const markup = { removed: [{ element: "script", count: 1 }], total: 1 };
    const lines = [
      at("/rules/0", { value: " a", written: "a", changes: ["edge-white-space"] }),
      at("/rules/1", { value: "b\u0000", written: "b", changes: ["control-characters"], removed: ["U+0000"] }),
      at("/rules/0", { written: "/a", changes: ["edge-white-space", "address-form"] }),
      at("/rules/1", { changes: ["control-characters", "disallowed-markup"], removed: ["U+0000"], markup }),
    ];
    expect(withLines({ notes: null, data }, lines).notes).toEqual([
      at("/rules/0", { value: " a", written: "/a", changes: ["edge-white-space", "address-form"] }),
      at("/rules/1", { changes: ["control-characters", "disallowed-markup"], removed: ["U+0000"], markup }),
    ]);
  });

  it("are one for each step where the path is cut, since two places can be cut alike", () => {
    const at = (path: string, value: string) => ({
      reason: "corrected",
      document: "p1",
      field: "rules",
      path,
      value: `${value}\u0000`,
      written: value,
    });
    const cut = `/rules/${"k".repeat(505)}\u2026${"k".repeat(512)}`;
    const exact = cut.slice(0, PATH_LIMIT);
    expect(withLines({ notes: null, data }, [at(cut, "a"), at(cut, "b")]).notes).toEqual([at(cut, "a"), at(cut, "b")]);
    expect(withLines({ notes: null, data }, [at(exact, "a"), at(exact, "b")]).notes).toEqual([
      { ...at(exact, "b"), value: "a\u0000" },
    ]);
  });

  it("take the place of those of an earlier run, which stay when the later one corrects nothing", () => {
    const first = [kept, ...corrected("rules", CORRECTIONS_LIMIT), more(80)];
    expect(withLines({ notes: first, data }, [...corrected("rules", CORRECTIONS_LIMIT), more(80)])).toEqual({
      notes: first,
    });
    expect(withLines({ notes: first, data }, corrected("title", 1))).toEqual({
      notes: [kept, ...corrected("title", 1)],
    });
    expect(withLines({ notes: first, data }, [kept])).toEqual({});
  });
});
