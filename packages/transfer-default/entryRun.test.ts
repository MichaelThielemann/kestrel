import { describe, expect, it } from "vitest";
import { CORRECTIONS_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import type { TransferReportLine } from "@michaelthielemann/kestrel-contracts/transferContext";
import { withLines } from "./entryRun.ts";

const corrected = (field: string, count: number): TransferReportLine[] => Array.from({ length: count }, (_, i) => ({ reason: "corrected", document: "p1", field, value: `${i} `, written: String(i) }));
const more = (total: number): TransferReportLine => ({ reason: "corrected-more", document: "p1", value: `${total} corrected values` });
const kept: TransferReportLine = { reason: "state-not-kept", document: "p1", field: "status", value: "draft", written: "live" };
const data = { title: " t", rules: [], tags: [] };

describe("transfer/default: the notes of an entry on corrected values", () => {
  it("are the first ones in the order of the file and the last number, whatever the order of the steps", () => {
    const { notes } = withLines({ notes: null, data }, [...corrected("tags", 3), ...corrected("rules", CORRECTIONS_LIMIT), more(CORRECTIONS_LIMIT + 3), kept, ...corrected("title", 1), more(CORRECTIONS_LIMIT + 4)]);
    expect(notes).toEqual([kept, ...corrected("title", 1), ...corrected("rules", CORRECTIONS_LIMIT - 1), more(CORRECTIONS_LIMIT + 4)]);
  });

  it("take the place of those of an earlier run, which stay when the later one corrects nothing", () => {
    const first = [kept, ...corrected("rules", CORRECTIONS_LIMIT), more(80)];
    expect(withLines({ notes: first, data }, [...corrected("rules", CORRECTIONS_LIMIT), more(80)])).toEqual({ notes: first });
    expect(withLines({ notes: first, data }, corrected("title", 1))).toEqual({ notes: [kept, ...corrected("title", 1)] });
    expect(withLines({ notes: first, data }, [kept])).toEqual({});
  });
});
