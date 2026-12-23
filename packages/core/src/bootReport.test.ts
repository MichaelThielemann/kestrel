import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BootWarning } from "./bootWarning.ts";
import { BOOT_REPORT_ENV, writeBootReport } from "./bootReport.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "boot-report-"));
  dirs.push(dir);
  return dir;
};

const WARNINGS: BootWarning[] = [
  { code: "module-warning", module: "content/default", check: "model-field-removed", message: "a field is gone", hint: "declare it again", stopsDeploy: true },
  { code: "module-warning", module: "probe/module", check: "note", message: "just a note" },
  { code: "unwritten-optional-read", message: "x", pipeline: "p", step: "s", key: "k" },
];

describe("the boot report", () => {
  it("writes nothing and names no variable by default", () => {
    const dir = scratch();
    writeBootReport(WARNINGS, {});
    expect(readdirSync(dir)).toEqual([]);
    expect(BOOT_REPORT_ENV).toBe("KESTREL_BOOT_REPORT");
  });

  it("writes the module warnings with module, check, text, fix and stopsDeploy into the file the variable names", () => {
    const file = join(scratch(), "report.json");
    writeBootReport(WARNINGS, { [BOOT_REPORT_ENV]: file });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      schema: 1,
      warnings: [
        { module: "content/default", check: "model-field-removed", message: "a field is gone", hint: "declare it again", stopsDeploy: true },
        { module: "probe/module", check: "note", message: "just a note", stopsDeploy: false },
      ],
    });
  });

  it("writes an empty report when the boot warned of nothing, so the file shows that the host supports it", () => {
    const file = join(scratch(), "report.json");
    writeBootReport([], { [BOOT_REPORT_ENV]: file });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ schema: 1, warnings: [] });
  });

  it("leaves no temporary file next to the report", () => {
    const dir = scratch();
    writeBootReport(WARNINGS, { [BOOT_REPORT_ENV]: join(dir, "report.json") });
    expect(readdirSync(dir)).toEqual(["report.json"]);
  });
});
