import { cp, rm, symlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { runCli } from "./cli-run.ts";
import { JUMP_RULES } from "./jumpRules.ts";
import type { UpgradeReport } from "./report.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "..", "..", "..", "test-fixtures", "upgrade", "minimal-6.0.1");
const EXAMPLE_MODULES = resolve(HERE, "..", "..", "..", "examples", "minimal", "node_modules");

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-6.0.1-");
  await cp(FIXTURE, dir, { recursive: true });
  await symlink(EXAMPLE_MODULES, join(dir, "node_modules"), "dir");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function run(argv: readonly string[]): Promise<{ code: number; report: UpgradeReport }> {
  const lines: string[] = [];
  const code = await runCli([argv[0]!, "--root", dir, "--json", "--from", "6.0.1", ...argv.slice(1)], {
    stdout: (line) => lines.push(line),
    stderr: () => undefined,
  });
  const reportLine = lines.find((line) => line.startsWith("{"));
  return { code, report: boundaryCast<UpgradeReport>(JSON.parse(reportLine ?? "{}"), "json") };
}

const JUMP_RULE_IDS = new Set(JUMP_RULES.map((r) => r.id));

function errorsOutsideJumpRules(report: UpgradeReport): string[] {
  return report.findings
    .filter((f) => f.severity === "error" && !JUMP_RULE_IDS.has(f.rule))
    .map((f) => `${f.rule}: ${f.message}`);
}

function jumpErrorsWithAnAutoFix(report: UpgradeReport): string[] {
  return report.findings
    .filter((f) => f.severity === "error" && JUMP_RULE_IDS.has(f.rule) && f.fix.kind === "auto")
    .map((f) => f.id);
}

describe("a project created on 6.0.1", { timeout: 60_000 }, () => {
  it("runs every tier of check, and only the jump rules report an error", async () => {
    const { report } = await run(["check"]);
    expect(report.tiers).toMatchObject({ source: "done", load: "done", boot: "done" });
    expect(errorsOutsideJumpRules(report)).toEqual([]);
  });

  it("leaves no error after fix --write that an edit could have resolved", async () => {
    const fix = await run(["fix", "--write", "--yes"]);
    expect(fix.code).not.toBe(2);
    const { report } = await run(["check"]);
    expect(report.tiers).toMatchObject({ source: "done", load: "done", boot: "done" });
    expect(errorsOutsideJumpRules(report)).toEqual([]);
    expect(jumpErrorsWithAnAutoFix(report)).toEqual([]);
  });
});
