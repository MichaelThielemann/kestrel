import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cronSyntaxProblems } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { runCli } from "./cli-run.ts";
import type { SourceRuleContext } from "./plugin.ts";
import type { UpgradeReport } from "./report.ts";
import { ENGINE_MAJOR, upgradingDocs } from "./ruleHelpers.ts";
import { cronSyntaxRule } from "./ruleCron.ts";
import { DEFAULT_RULES, readFileOrUndefined } from "./rules.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "__fixtures__", "cron-6.1");

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-cron-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function context(): SourceRuleContext {
  return { root: dir, scratch: dir, readFile: readFileOrUndefined, answers: new Map() };
}

async function write(relPath: string, content: string): Promise<string> {
  const file = join(dir, relPath);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, content);
  return file;
}

function config(triggers: string): string {
  return `export default { modules: [], triggers: [${triggers}] };\n`;
}

describe("cron/syntax", () => {
  it("is a source rule of the 7.0 jump and one of the built-in rules", () => {
    expect(cronSyntaxRule.needs).toBe("source");
    expect(cronSyntaxRule.since).toBe("7.0.0");
    expect(DEFAULT_RULES.map((r) => r.id)).toContain("cron/syntax");
  });

  it("names file, line, field and part of an expression outside the syntax and offers no fix", async () => {
    const file = await write("kestrel.config.ts", config('\n    { cron: "-30 3 * * *", pipeline: "nightly" },\n'));
    const findings = await cronSyntaxRule.check(context());
    expect(findings).toHaveLength(1);
    const [found] = findings;
    expect(found?.rule).toBe("cron/syntax");
    expect(found?.severity).toBe("error");
    expect(found?.fix).toEqual({ kind: "manual" });
    expect(found?.where).toMatchObject({ file, line: 2, pipeline: "nightly" });
    expect(found?.message).toContain('minute "-30"');
    expect(found?.message).toContain('"-30 3 * * *"');
    expect(found?.docs).toBe(upgradingDocs("cron-syntax"));
  });

  it("reports the text core's syntax check gives for each part, not a copy of it", async () => {
    const expression = "1-2-3 0x1 * * *";
    await write("kestrel.config.ts", config(`{ cron: "${expression}", pipeline: "nightly" }`));
    const findings = await cronSyntaxRule.check(context());
    const problems = cronSyntaxProblems(expression);
    expect(problems).toHaveLength(2);
    expect(findings).toHaveLength(2);
    problems.forEach((problem, index) => expect(findings[index]?.message).toContain(problem));
    expect(new Set(findings.map((f) => f.id)).size).toBe(2);
  });

  it("reads an expression written as a template literal and in a .mjs or .js config", async () => {
    await write(
      "kestrel.config.mjs",
      "export default { modules: [], triggers: [{ cron: `*/x * * * *`, pipeline: 'a' }] };\n",
    );
    const findings = await cronSyntaxRule.check(context());
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain('minute "*/x"');
  });

  it("stays silent for expressions inside the syntax, including steps, lists and ranges", async () => {
    await write(
      "kestrel.config.ts",
      config('{ cron: "*/15 0-6,22 1-31 * 1-5", pipeline: "a" }, { cron: "0 3 * * 0", pipeline: "b" }'),
    );
    expect(await cronSyntaxRule.check(context())).toEqual([]);
  });

  it("leaves an expression with another field count to the boot check", async () => {
    await write("kestrel.config.ts", config('{ cron: "-30 3 * *", pipeline: "a" }'));
    expect(await cronSyntaxRule.check(context())).toEqual([]);
  });

  it("ignores a cron string that is no trigger, an expression it cannot read and files that are no config", async () => {
    await write(
      "kestrel.config.ts",
      config('{ cron: "-30 3 * * *" }, { cron: schedule, pipeline: "a" }, { http: "GET /x", pipeline: "a" }'),
    );
    await write("src/other.ts", 'export const t = { cron: "-30 3 * * *", pipeline: "a" };\n');
    await write("node_modules/dep/kestrel.config.ts", config('{ cron: "-30 3 * * *", pipeline: "a" }'));
    expect(await cronSyntaxRule.check(context())).toEqual([]);
  });

  it("skips a config that does not parse", async () => {
    await write("kestrel.config.ts", "export default {{{\n");
    expect(await cronSyntaxRule.check(context())).toEqual([]);
  });
});

describe("cron/syntax on a 6.1 project", () => {
  async function check(extra: string[] = []): Promise<UpgradeReport> {
    const lines: string[] = [];
    await runCli(["check", "--root", FIXTURE, "--json", ...extra], {
      stdout: (line) => lines.push(line),
      stderr: () => undefined,
      forceInstalledMajor: ENGINE_MAJOR - 1,
    });
    return boundaryCast<UpgradeReport>(JSON.parse(lines.join("\n")), "json");
  }

  it("is reported by check before the packages are updated, for the one expression outside the syntax", async () => {
    const report = await check(["--from", "6.1.0"]);
    const found = report.findings.filter((f) => f.rule === "cron/syntax");
    expect(found).toHaveLength(1);
    expect(found[0]?.where.line).toBe(9);
    expect(found[0]?.where.file).toBe(join(FIXTURE, "kestrel.config.ts"));
  });

  it("is dropped for a project that already runs 7.0", async () => {
    const report = await check(["--from", "7.0.0"]);
    expect(report.findings.some((f) => f.rule === "cron/syntax")).toBe(false);
  });
});
