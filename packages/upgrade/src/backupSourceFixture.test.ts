import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { runCli } from "./cli-run.ts";
import type { UpgradeReport } from "./report.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "__fixtures__", "backup-source-6.1");

describe("kestrel-upgrade check against the backup-source-6.1 fixture", () => {
  it("reports a backup-blobstore entry without source as a boot error of its own config", async () => {
    const lines: string[] = [];
    await runCli(["check", "--root", FIXTURE, "--json"], {
      stdout: (line) => lines.push(line),
      stderr: () => undefined,
      forceInstalledMajor: 6,
    });
    const report = boundaryCast<UpgradeReport>(JSON.parse(lines.join("\n")), "json");
    const configError = report.findings.find((f) => f.rule === "boot/invalid-module-config");
    expect(configError?.where.module).toBe("backup/blobstore");
    expect(configError?.message).toContain("source");
  });
});
