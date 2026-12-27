import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { applyEdits } from "./apply.ts";
import { runCli } from "./cli-run.ts";
import type { SourceRuleContext } from "./plugin.ts";
import type { UpgradeReport } from "./report.ts";
import { ENGINE_MAJOR, upgradingDocs } from "./ruleHelpers.ts";
import { auditRetentionRule, YES_RETENTION_DAYS } from "./ruleAuditRetention.ts";
import { DEFAULT_RULES, readFileOrUndefined } from "./rules.ts";
import { createScratchCopy } from "./scratch.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "__fixtures__", "audit-retention-6.1");
const USE = "@michaelthielemann/kestrel-audit-persistence";

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-audit-retention-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function context(answers: Record<string, string> = {}): SourceRuleContext {
  return { root: dir, scratch: dir, readFile: readFileOrUndefined, answers: new Map(Object.entries(answers)) };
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

describe("audit/retention-days", () => {
  it("is a source rule of the 7.0 jump and one of the built-in rules", () => {
    expect(auditRetentionRule.needs).toBe("source");
    expect(auditRetentionRule.since).toBe("7.0.0");
    expect(DEFAULT_RULES.map((r) => r.id)).toContain("audit/retention-days");
  });

  it("asks for the days of an entry with an empty config, with 3650 as the value --yes takes", async () => {
    const file = await write("kestrel.config.ts", config(`\n    { use: "${USE}", config: {} },\n`));
    const findings = await auditRetentionRule.check(context());
    expect(findings).toHaveLength(1);
    const [found] = findings;
    expect(found?.rule).toBe("audit/retention-days");
    expect(found?.where).toMatchObject({ file, line: 2, module: USE });
    expect(found?.docs).toBe(upgradingDocs("audit-retention-days"));
    expect(found?.message).toContain("without limit");
    expect(found?.message).toContain("90 days");
    expect(found?.message).toContain("audit.prune");
    expect(found?.fix).toMatchObject({
      kind: "ask",
      question: "retention-days:kestrel.config.ts:0",
      choices: [],
      defaultValue: "3650",
    });
    expect(found?.fix.kind === "ask" ? found.fix.closedChoices : undefined).toBeUndefined();
    expect(YES_RETENTION_DAYS).toBe("3650");
  });

  it("asks for an entry without any config and for one whose config holds other keys", async () => {
    await write(
      "kestrel.config.ts",
      config(`{ use: "${USE}" }, { use: "./audit.ts", config: {} }, { use: "${USE}?a", config: { other: 1 } }`),
    );
    const findings = await auditRetentionRule.check(context());
    expect(findings.map((f) => (f.fix.kind === "ask" ? f.fix.question : f.fix.kind))).toEqual([
      "retention-days:kestrel.config.ts:0",
      "retention-days:kestrel.config.ts:1",
    ]);
  });

  it("writes the answer, also 90, into the entry's config", async () => {
    for (const days of ["120", "90"]) {
      const source = config(`{ use: "${USE}", config: {} }`);
      const file = await write("kestrel.config.ts", source);
      const [found] = await auditRetentionRule.check(context({ "retention-days:kestrel.config.ts:0": days }));
      expect(found?.fix.kind).toBe("auto");
      expect(found?.message).toContain(`retentionDays: ${days}`);
      const edits = found?.fix.kind === "auto" ? found.fix.edits : [];
      expect(applyEdits(source, edits).text).toBe(config(`{ use: "${USE}", config: {retentionDays: ${days}} }`));
      expect(edits.every((edit) => edit.file === file)).toBe(true);
    }
  });

  it("creates the config of an entry that has none, and keeps its other keys", async () => {
    const bare = config(`{ use: "${USE}" }`);
    await write("kestrel.config.ts", bare);
    const [first] = await auditRetentionRule.check(context({ "retention-days:kestrel.config.ts:0": "30" }));
    expect(applyEdits(bare, first?.fix.kind === "auto" ? first.fix.edits : []).text).toBe(
      config(`{ use: "${USE}", config: { retentionDays: 30 } }`),
    );
    const other = config(`{ use: "${USE}", config: { other: true } }`);
    await write("kestrel.config.ts", other);
    const [second] = await auditRetentionRule.check(context({ "retention-days:kestrel.config.ts:0": "30" }));
    expect(applyEdits(other, second?.fix.kind === "auto" ? second.fix.edits : []).text).toBe(
      config(`{ use: "${USE}", config: { other: true, retentionDays: 30 } }`),
    );
  });

  it("leaves an entry that has the key alone, whatever its value", async () => {
    await write(
      "kestrel.config.ts",
      config(
        `{ use: "${USE}", config: { retentionDays: 365 } }, { use: "${USE}", config: { retentionDays: undefined } }`,
      ),
    );
    expect(await auditRetentionRule.check(context())).toEqual([]);
  });

  it("reports nothing without the module, for an unreadable config literal and for a config that does not parse", async () => {
    await write("kestrel.config.ts", config(`{ use: "./other.ts", config: {} }`));
    await write(
      "a/kestrel.config.ts",
      config(`{ use: "${USE}", config: settings }, { use: "${USE}", config: { ...base } }`),
    );
    await write("b/kestrel.config.ts", "export default {{{\n");
    await write("node_modules/dep/kestrel.config.ts", config(`{ use: "${USE}", config: {} }`));
    await write("src/other.ts", config(`{ use: "${USE}", config: {} }`));
    expect(await auditRetentionRule.check(context())).toEqual([]);
  });

  it("numbers every entry of the module in the file, so an entry with the key does not shift the question of the next", async () => {
    await write(
      "kestrel.config.ts",
      config(
        `{ use: "${USE}", config: { retentionDays: 30 } }, { use: "${USE}", config: {} }, { use: "${USE}?a", config: settings }, { use: "${USE}", config: {} }`,
      ),
    );
    const findings = await auditRetentionRule.check(context());
    expect(findings.map((f) => (f.fix.kind === "ask" ? f.fix.question : ""))).toEqual([
      "retention-days:kestrel.config.ts:1",
      "retention-days:kestrel.config.ts:3",
    ]);
  });

  it("keeps the question of an entry after an answer is applied, so a reused answers file never gives it another entry's value", async () => {
    const before = config(`{ use: "${USE}", config: { retentionDays: 30 } }, { use: "${USE}", config: {} }`);
    await write("kestrel.config.ts", before);
    const answers = { "retention-days:kestrel.config.ts:1": "120" };
    const [first] = await auditRetentionRule.check(context(answers));
    expect(first?.fix.kind).toBe("auto");
    const after = config(
      `{ use: "${USE}", config: { retentionDays: 30 } }, { use: "${USE}", config: {retentionDays: 120} }`,
    );
    expect(applyEdits(before, first?.fix.kind === "auto" ? first.fix.edits : []).text).toBe(after);
    await write("kestrel.config.ts", after);
    expect(await auditRetentionRule.check(context(answers))).toEqual([]);
  });

  it("asks once per entry, and per config file", async () => {
    await write("kestrel.config.ts", config(`{ use: "${USE}", config: {} }, { use: "${USE}", config: { other: 1 } }`));
    await write("env/kestrel.config.mjs", config(`{ use: "${USE}", config: {} }`));
    const findings = await auditRetentionRule.check(context());
    expect(findings).toHaveLength(3);
    expect(new Set(findings.map((f) => f.id)).size).toBe(3);
    expect(new Set(findings.map((f) => (f.fix.kind === "ask" ? f.fix.question : ""))).size).toBe(3);
  });

  it("writes each entry's own answer when two entries share a use", async () => {
    const source = config(`{ use: "${USE}", config: {} }, { use: "${USE}", config: {} }`);
    await write("kestrel.config.ts", source);
    const findings = await auditRetentionRule.check(
      context({ "retention-days:kestrel.config.ts:0": "10", "retention-days:kestrel.config.ts:1": "20" }),
    );
    const edits = findings.flatMap((f) => (f.fix.kind === "auto" ? f.fix.edits : []));
    expect(applyEdits(source, edits).text).toBe(
      config(`{ use: "${USE}", config: {retentionDays: 10} }, { use: "${USE}", config: {retentionDays: 20} }`),
    );
  });

  it("refuses an answer that is no whole number of days above zero, without an edit", async () => {
    await write("kestrel.config.ts", config(`{ use: "${USE}", config: {} }`));
    for (const answer of ["0", "-5", "1.5", "a year", ""]) {
      const [found] = await auditRetentionRule.check(context({ "retention-days:kestrel.config.ts:0": answer }));
      expect(found?.severity).toBe("error");
      expect(found?.fix).toEqual({ kind: "manual" });
      expect(found?.message).toContain("not a whole number of days");
    }
  });
});

describe("audit/retention-days on a 6.1 project", () => {
  async function run(argv: string[]): Promise<UpgradeReport> {
    const lines: string[] = [];
    await runCli(argv, {
      stdout: (line) => lines.push(line),
      stderr: () => undefined,
      forceInstalledMajor: ENGINE_MAJOR - 1,
      isInteractive: false,
    });
    return boundaryCast<UpgradeReport>(JSON.parse(lines.find((line) => line.startsWith("{")) ?? "{}"), "json");
  }

  it("is asked by check before the packages are updated, and dropped for a project that runs 7.0", async () => {
    const asked = await run(["check", "--root", FIXTURE, "--json", "--from", "6.1.0"]);
    const found = asked.findings.filter((f) => f.rule === "audit/retention-days");
    expect(found).toHaveLength(1);
    expect(found[0]?.fix.kind).toBe("ask");
    expect(found[0]?.where.line).toBe(6);
    const done = await run(["check", "--root", FIXTURE, "--json", "--from", "7.0.0"]);
    expect(done.findings.some((f) => f.rule === "audit/retention-days")).toBe(false);
  });

  it("writes 3650 under --yes and reports the value", async () => {
    const scratch = await createScratchCopy(FIXTURE);
    try {
      const lines: string[] = [];
      await runCli(["fix", "--root", scratch.dir, "--write", "--yes", "--allow-dirty", "--from", "6.1.0"], {
        stdout: (line) => lines.push(line),
        stderr: () => undefined,
        forceInstalledMajor: ENGINE_MAJOR - 1,
        isInteractive: false,
      });
      expect(await readFile(join(scratch.dir, "kestrel.config.ts"), "utf8")).toContain("config: {retentionDays: 3650}");
      expect(lines.join("\n")).toContain("retentionDays: 3650");
    } finally {
      await rm(scratch.dir, { recursive: true, force: true });
    }
  });

  it("writes the answer of --answers, 90 included", async () => {
    const scratch = await createScratchCopy(FIXTURE);
    try {
      const answers = join(scratch.dir, "answers.json");
      await writeFile(answers, JSON.stringify({ "retention-days:kestrel.config.ts:0": "90" }));
      await runCli(
        ["fix", "--root", scratch.dir, "--write", "--yes", "--allow-dirty", "--from", "6.1.0", "--answers", answers],
        {
          stdout: () => undefined,
          stderr: () => undefined,
          forceInstalledMajor: ENGINE_MAJOR - 1,
          isInteractive: false,
        },
      );
      expect(await readFile(join(scratch.dir, "kestrel.config.ts"), "utf8")).toContain("config: {retentionDays: 90}");
    } finally {
      await rm(scratch.dir, { recursive: true, force: true });
    }
  });
});
