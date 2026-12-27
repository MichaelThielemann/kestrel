import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { runCli } from "./cli-run.ts";
import type { SourceRuleContext } from "./plugin.ts";
import type { UpgradeReport } from "./report.ts";
import { ENGINE_MAJOR, upgradingDocs } from "./ruleHelpers.ts";
import { restoreChecksumRule } from "./ruleRestoreChecksum.ts";
import { versionBelow } from "./ruleSince.ts";
import { DEFAULT_RULES, readFileOrUndefined } from "./rules.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "__fixtures__", "restore-checksum-6.0");

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-restore-checksum-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function context(from?: string): SourceRuleContext {
  return {
    root: dir,
    scratch: dir,
    readFile: readFileOrUndefined,
    answers: new Map(),
    ...(from === undefined ? {} : { from }),
  };
}

async function write(relPath: string, content: string): Promise<string> {
  const file = join(dir, relPath);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, content);
  return file;
}

function config(modules: string): string {
  return `export default { modules: [${modules}], triggers: [] };\n`;
}

const REPLICATION = '{ use: "@michaelthielemann/kestrel-replication-sqlite", config: {} }';
const BACKUP = '{ use: "@michaelthielemann/kestrel-backup-blobstore", config: {} }';

describe("storage/restore-checksum", () => {
  it("is a source rule of the 7.0 jump and one of the built-in rules", () => {
    expect(restoreChecksumRule.needs).toBe("source");
    expect(restoreChecksumRule.since).toBe("7.0.0");
    expect(DEFAULT_RULES.map((r) => r.id)).toContain("storage/restore-checksum");
  });

  it("reports each of the two modules with file and line, links the section on checksums and offers no fix", async () => {
    const file = await write("kestrel.config.ts", config(`\n    ${REPLICATION},\n    ${BACKUP},\n`));
    const findings = await restoreChecksumRule.check(context("6.0.1"));
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => f.where.line)).toEqual([2, 3]);
    expect(findings[0]?.where.file).toBe(file);
    expect(findings[0]?.message).toContain("replication-sqlite");
    expect(findings[1]?.message).toContain("backup-blobstore");
    expect(new Set(findings.map((f) => f.id)).size).toBe(2);
    for (const found of findings) {
      expect(found.rule).toBe("storage/restore-checksum");
      expect(found.fix).toEqual({ kind: "manual" });
      expect(found.docs).toBe(upgradingDocs("restores-need-a-checksum"));
    }
  });

  it("reports without --from, since the version the project comes from is unknown", async () => {
    await write("kestrel.config.ts", config(REPLICATION));
    expect(await restoreChecksumRule.check(context())).toHaveLength(1);
  });

  it("reports for a version below 6.1.0 and stays silent from 6.1.0 on", async () => {
    await write("kestrel.config.ts", config(REPLICATION));
    for (const from of ["6.0.0", "6.0.9", "6.1.0-rc.1"])
      expect(await restoreChecksumRule.check(context(from)), from).toHaveLength(1);
    for (const from of ["6.1.0", "6.1.3", "6.2.0"])
      expect(await restoreChecksumRule.check(context(from)), from).toEqual([]);
  });

  it("stays silent without either module, for another module with a similar name and outside a config file", async () => {
    await write(
      "kestrel.config.ts",
      config(
        '{ use: "@michaelthielemann/kestrel-persistence-sqlite", config: {} }, { use: "./replication-sqlite-extras.ts" }',
      ),
    );
    await write("src/other.ts", config(REPLICATION));
    await write("node_modules/dep/kestrel.config.ts", config(REPLICATION));
    await write("broken/kestrel.config.ts", "export default {{{\n");
    expect(await restoreChecksumRule.check(context("6.0.1"))).toEqual([]);
  });

  it("reads a local module file that is named like the module", async () => {
    await write("kestrel.config.ts", config('{ use: "./modules/backup-blobstore.ts" }'));
    expect(await restoreChecksumRule.check(context("6.0.1"))).toHaveLength(1);
  });
});

describe("versionBelow", () => {
  it("compares the three numbers, ranks a prerelease below its release and answers false for an unreadable version", () => {
    expect(versionBelow("6.0.9", "6.1.0")).toBe(true);
    expect(versionBelow("6.1.0", "6.1.0")).toBe(false);
    expect(versionBelow("6.1.0-rc.1", "6.1.0")).toBe(true);
    expect(versionBelow("7.0.0", "6.1.0")).toBe(false);
    expect(versionBelow("six", "6.1.0")).toBe(false);
  });
});

describe("storage/restore-checksum on a 6.0 project", () => {
  async function check(extra: string[]): Promise<UpgradeReport> {
    const lines: string[] = [];
    await runCli(["check", "--root", FIXTURE, "--json", ...extra], {
      stdout: (line) => lines.push(line),
      stderr: () => undefined,
      forceInstalledMajor: ENGINE_MAJOR - 1,
    });
    return boundaryCast<UpgradeReport>(JSON.parse(lines.join("\n")), "json");
  }

  it("is reported by check for a project from 6.0.1, once per module", async () => {
    const report = await check(["--from", "6.0.1"]);
    const found = report.findings.filter((f) => f.rule === "storage/restore-checksum");
    expect(found.map((f) => f.where.module)).toEqual([
      "@michaelthielemann/kestrel-replication-sqlite",
      "@michaelthielemann/kestrel-backup-blobstore",
    ]);
  });

  it("is dropped for a project from 6.1.0, which wrote the checksums, and for one that already runs 7.0", async () => {
    for (const from of ["6.1.0", "7.0.0"])
      expect(
        (await check(["--from", from])).findings.some((f) => f.rule === "storage/restore-checksum"),
        from,
      ).toBe(false);
  });
});
