import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { LOCALE_CODE as CONTENT_LOCALE_CODE } from "@michaelthielemann/kestrel-content-default/impl";
import { runCli } from "./cli-run.ts";
import type { SourceRuleContext } from "./plugin.ts";
import type { UpgradeReport } from "./report.ts";
import { ENGINE_MAJOR, upgradingDocs } from "./ruleHelpers.ts";
import { LOCALE_CODE, localeCodeRule } from "./ruleLocaleCode.ts";
import { DEFAULT_RULES, readFileOrUndefined } from "./rules.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "__fixtures__", "locale-code-6.1");

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-locale-code-");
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

function config(contentConfig: string, use = "@michaelthielemann/kestrel-content-default"): string {
  return `export default { modules: [{ use: "${use}", config: ${contentConfig} }], triggers: [] };\n`;
}

describe("config/locale-code", () => {
  it("is a source rule of the 7.0 jump and one of the built-in rules", () => {
    expect(localeCodeRule.needs).toBe("source");
    expect(localeCodeRule.since).toBe("7.0.0");
    expect(DEFAULT_RULES.map((r) => r.id)).toContain("config/locale-code");
  });

  it("uses the pattern content-default checks the codes against", () => {
    expect(LOCALE_CODE.source).toBe(CONTENT_LOCALE_CODE.source);
  });

  it("reports a code in locales and one in defaultLocale, each with file, line and the key, without a fix", async () => {
    const file = await write(
      "kestrel.config.ts",
      config('{\n  locales: ["de.CH", "en", "fr CH"],\n  defaultLocale: "de:CH",\n}'),
    );
    const findings = await localeCodeRule.check(context());
    expect(findings.map((f) => [f.where.path, f.where.line])).toEqual([
      ["locales", 2],
      ["locales", 2],
      ["defaultLocale", 3],
    ]);
    expect(findings.map((f) => f.message)).toEqual([
      expect.stringContaining('"de.CH"'),
      expect.stringContaining('"fr CH"'),
      expect.stringContaining('"de:CH"'),
    ]);
    expect(
      findings.every(
        (f) =>
          f.rule === "config/locale-code" && f.severity === "error" && f.fix.kind === "manual" && f.where.file === file,
      ),
    ).toBe(true);
    expect(findings[0]?.docs).toBe(upgradingDocs("config-locale-code"));
    expect(new Set(findings.map((f) => f.id)).size).toBe(3);
  });

  it("stays silent for codes with a region, an underscore or digits", async () => {
    await write("kestrel.config.ts", config('{ locales: ["de", "de-CH", "pt_BR", "es-419"], defaultLocale: "de" }'));
    expect(await localeCodeRule.check(context())).toEqual([]);
  });

  it("reads only the content-default entry, also under a relative use and with a query suffix", async () => {
    await write("kestrel.config.ts", config('{ locales: ["a.b"] }', "./other.ts"));
    expect(await localeCodeRule.check(context())).toEqual([]);
    await write("kestrel.config.ts", config('{ locales: ["a.b"] }', "./modules/content-default.ts?x=1"));
    expect(await localeCodeRule.check(context())).toHaveLength(1);
  });

  it("skips a code that is not a plain string and a config without locales", async () => {
    await write("kestrel.config.ts", config("{ locales: [code, `${x}`], defaultLocale: DEFAULT }"));
    expect(await localeCodeRule.check(context())).toEqual([]);
    await write("kestrel.config.ts", config("{ types: {} }"));
    expect(await localeCodeRule.check(context())).toEqual([]);
  });
});

describe("config/locale-code on a 6.1 project", () => {
  it("is reported by check before the packages are updated, and dropped for a project that runs 7.0", async () => {
    const run = async (from: string): Promise<UpgradeReport> => {
      const lines: string[] = [];
      await runCli(["check", "--root", FIXTURE, "--json", "--from", from], {
        stdout: (line) => lines.push(line),
        stderr: () => undefined,
        forceInstalledMajor: ENGINE_MAJOR - 1,
      });
      return boundaryCast<UpgradeReport>(JSON.parse(lines.join("\n")), "json");
    };
    const found = (await run("6.1.0")).findings.filter((f) => f.rule === "config/locale-code");
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toContain('"de.CH"');
    expect((await run("7.0.0")).findings.some((f) => f.rule === "config/locale-code")).toBe(false);
  });
});
