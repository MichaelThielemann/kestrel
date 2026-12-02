import { describe, expect, it } from "vitest";
import { renderHuman, summarize, type Finding, type UpgradeReport } from "./report.ts";

function finding(id: string, severity: Finding["severity"], fix: Finding["fix"]): Finding {
  return { id, rule: id, severity, tier: "source", where: {}, message: `${id} message`, suggestion: `${id} suggestion`, fix, docs: "n/a" };
}

describe("renderHuman", () => {
  const findings: Finding[] = [
    finding("manual-error", "error", { kind: "manual" }),
    ...Array.from({ length: 6 }, (_, i) => finding(`auto-warning-${i}`, "warning", { kind: "auto", edits: [] })),
  ];
  const report: UpgradeReport = {
    schema: 1,
    tool: { name: "kestrel-upgrade", version: "0.0.0" },
    target: "6.0.0",
    project: { root: "/project", kind: "test", installed: {} },
    tiers: { source: "done", load: "done", boot: "done", data: "not-run" },
    summary: summarize(findings),
    findings,
  };

  it("keeps the counts by severity and by fix kind apart in the last line", () => {
    const lines = renderHuman(report).split("\n");
    expect(lines.at(-1)).toBe("1 errors · 6 warnings · 0 info · fixes: 6 auto, 0 ask, 1 manual");
  });

  it("summarizes severities and fix kinds over every finding", () => {
    expect(summarize(findings)).toEqual({ error: 1, warning: 6, info: 0, auto: 6, ask: 0, manual: 1 });
  });
});
