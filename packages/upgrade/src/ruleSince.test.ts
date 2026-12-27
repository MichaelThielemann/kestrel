import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { runCli } from "./cli-run.ts";
import { JUMP_RULES } from "./jumpRules.ts";
import type { LoadResult, Rule, SourceRule, UpgradePlugin } from "./plugin.ts";
import { mergeRules } from "./pluginRules.ts";
import type { UpgradeReport } from "./report.ts";
import { ENGINE_MAJOR, KESTREL_RANGE, SOURCE_MAJOR } from "./ruleHelpers.ts";
import { DEFAULT_RULES, STANDING_RULES } from "./rules.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const PACKAGE_JSON = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
const NEXT = `${SOURCE_MAJOR + 1}.0.0`;

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-since-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function run(
  argv: readonly string[],
  plugins: readonly UpgradePlugin[] = [],
): Promise<{ code: number; report?: UpgradeReport; stderr: string[] }> {
  const lines: string[] = [];
  const stderr: string[] = [];
  const code = await runCli([argv[0]!, "--root", dir, "--json", ...argv.slice(1)], {
    stdout: (line) => lines.push(line),
    stderr: (line) => stderr.push(line),
    plugins,
  });
  return lines.length === 0
    ? { code, stderr }
    : { code, report: boundaryCast<UpgradeReport>(JSON.parse(lines.join("\n")), "json"), stderr };
}

function rulesOf(report: UpgradeReport | undefined): string[] {
  return (report?.findings ?? []).map((f) => f.rule);
}

async function projectWithDescribeBeforeStrict(): Promise<void> {
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "app", dependencies: { "@michaelthielemann/kestrel": KESTREL_RANGE } }),
  );
  await writeFile(
    join(dir, "schema.ts"),
    'import { z } from "zod";\nexport const note = z.object({ title: z.string() }).describe("A note").strict();\n',
  );
}

function hostProject(): LoadResult {
  return {
    project: {
      input: { config: { modules: [], triggers: [] }, modules: {}, pipelines: [] },
      kind: "host",
      configFile: join(dir, "host.config.ts"),
      moduleFiles: new Map(),
      pipelineFiles: [],
    },
    issues: [],
  };
}

function hostRule(id: string, since?: string): SourceRule {
  return {
    id,
    needs: "source",
    ...(since === undefined ? {} : { since }),
    check: () => [
      {
        id,
        rule: id,
        severity: "info",
        tier: "source",
        where: {},
        message: id,
        suggestion: "n/a",
        fix: { kind: "none" },
        docs: "n/a",
      },
    ],
  };
}

function hostPlugin(rules: readonly Rule[]): UpgradePlugin {
  return { kind: "host", detect: () => true, load: () => Promise.resolve(hostProject()), rules };
}

describe("since on the built-in rules", () => {
  const jump = hostRule("jump/next", NEXT);
  const standing = hostRule("standing/any");
  const idsFrom = (from: string | undefined): string[] =>
    mergeRules([standing, jump], undefined, from === undefined ? {} : { from }).rules.map((r) => r.id);

  it("runs a rule with since without --from, or when --from is below it", () => {
    expect(idsFrom(undefined)).toEqual(["standing/any", "jump/next"]);
    for (const from of [`${SOURCE_MAJOR}.0.1`, `${SOURCE_MAJOR + 1}.0.0-rc.1`])
      expect(idsFrom(from), from).toContain("jump/next");
  });

  it("skips a rule with since when --from is at or above it, and keeps the rules without since", () => {
    for (const from of [NEXT, `${SOURCE_MAJOR + 1}.0.1`, `${SOURCE_MAJOR + 1}.1.0-rc.1`])
      expect(idsFrom(from), from).toEqual(["standing/any"]);
  });

  it("keeps a standing rule under --from in a run of check and fix", async () => {
    await projectWithDescribeBeforeStrict();
    for (const command of ["check", "fix"])
      expect(rulesOf((await run([command, "--from", `${SOURCE_MAJOR}.0.1`])).report), command).toContain(
        "zod/describe-order",
      );
  });

  it("refuses a --from that is not a version", async () => {
    await projectWithDescribeBeforeStrict();
    for (const argv of [
      ["check", "--from", "six"],
      ["check", "--from"],
      ["fix", "--from", "6.1"],
      ["check", "--from-host", "latest"],
    ]) {
      const { code, report, stderr } = await run(argv);
      expect(code).toBe(2);
      expect(report).toBeUndefined();
      expect(stderr.join("\n")).toMatch(/--from(-host)? needs a version such as 6\.0\.1/);
    }
  });

  it("warns about a --from above the engine's major and still runs", async () => {
    await projectWithDescribeBeforeStrict();
    const { report } = await run(["check", "--from", `${ENGINE_MAJOR + 1}.0.0`]);
    const warning = report?.findings.find((f) => f.rule === "upgrade/from");
    expect(warning?.severity).toBe("warning");
    expect(warning?.message).toContain(`major above this engine's ${ENGINE_MAJOR}`);
    expect(warning?.id).toBe("upgrade/from:from-major");
  });

  it("warns about a --from-host when no host plugin owns the project", async () => {
    await projectWithDescribeBeforeStrict();
    const { report } = await run(["check", "--from-host", "3.0.1"]);
    expect(report?.findings.find((f) => f.rule === "upgrade/from")?.message).toContain(
      "no host plugin owns this project",
    );
    expect(rulesOf(report)).toContain("zod/describe-order");
  });
});

describe("the built-in rule lists", () => {
  it("are the standing rules followed by the jump rules, each id once", () => {
    expect(DEFAULT_RULES.map((r) => r.id)).toEqual([...STANDING_RULES, ...JUMP_RULES].map((r) => r.id));
    expect(new Set(DEFAULT_RULES.map((r) => r.id)).size).toBe(DEFAULT_RULES.length);
  });

  it("give a standing rule no since", () => {
    for (const rule of STANDING_RULES) expect(rule.since, rule.id).toBeUndefined();
  });

  it("give every jump rule a since in the major after the source major", () => {
    for (const rule of JUMP_RULES) {
      expect(rule.since, rule.id).toMatch(/^\d+\.\d+\.\d+$/);
      expect(Number(rule.since?.split(".")[0]), rule.id).toBe(SOURCE_MAJOR + 1);
    }
  });

  it("start from the engine's own major or the one before it", () => {
    expect([SOURCE_MAJOR, SOURCE_MAJOR + 1]).toContain(ENGINE_MAJOR);
  });
});

describe("since on a plugin's rules", () => {
  it("runs every plugin rule without --from-host, even under --from", async () => {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: {} }));
    const { report } = await run(
      ["check", "--from", `${SOURCE_MAJOR}.0.1`],
      [hostPlugin([hostRule("host/old", "3.0.0"), hostRule("host/any")])],
    );
    expect(rulesOf(report)).toEqual(expect.arrayContaining(["host/old", "host/any"]));
  });

  it("compares a plugin rule's since with --from-host", async () => {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: {} }));
    const plugin = hostPlugin([hostRule("host/old", "3.0.0"), hostRule("host/any")]);
    const below = await run(["check", "--from-host", "2.9.0"], [plugin]);
    expect(rulesOf(below.report)).toEqual(expect.arrayContaining(["host/old", "host/any"]));
    const above = await run(["check", "--from-host", "3.0.1"], [plugin]);
    expect(rulesOf(above.report)).toContain("host/any");
    expect(rulesOf(above.report)).not.toContain("host/old");
  });

  it("runs a plugin rule whose since is not a version and reports the plugin", async () => {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: {} }));
    const { report } = await run(["check", "--from-host", "3.0.1"], [hostPlugin([hostRule("host/odd", "soon")])]);
    expect(rulesOf(report)).toContain("host/odd");
    const warning = report?.findings.find((f) => f.rule === "upgrade/from");
    expect(warning?.severity).toBe("warning");
    expect(warning?.message).toContain('rule "host/odd" has since "soon"');
    expect(warning?.id).toBe("upgrade/from:since:host/odd");
    expect(rulesOf(report)).not.toContain("load/failed");
  });
});

describe("a project below the source major", () => {
  const command = `npx @michaelthielemann/kestrel-cli@${SOURCE_MAJOR} upgrade`;

  async function expectRefused(argv: readonly string[], major: number): Promise<void> {
    const { code, report, stderr } = await run(argv);
    expect(code, argv.join(" ")).toBe(2);
    expect(report).toBeUndefined();
    expect(stderr.join("\n")).toContain(`this project is on kestrel ${major}.x`);
    expect(stderr.join("\n")).toContain(command);
  }

  it("is refused by every command when its package.json declares an older major and nothing is installed", async () => {
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "app", dependencies: { "@michaelthielemann/kestrel": `^${SOURCE_MAJOR - 1}.8.1` } }),
    );
    for (const name of ["check", "fix", "data", "migrate"]) await expectRefused([name], SOURCE_MAJOR - 1);
  });

  it("is refused when the installed core is an older major, whatever the declared range says", async () => {
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "app", dependencies: { "@michaelthielemann/kestrel": KESTREL_RANGE } }),
    );
    const installed = join(dir, "node_modules", "@michaelthielemann", "kestrel");
    await mkdir(installed, { recursive: true });
    await writeFile(
      join(installed, "package.json"),
      JSON.stringify({ name: "@michaelthielemann/kestrel", version: `${SOURCE_MAJOR - 1}.8.1` }),
    );
    await expectRefused(["check"], SOURCE_MAJOR - 1);
  });

  it("is refused when --from names an older major", async () => {
    await projectWithDescribeBeforeStrict();
    await expectRefused(["check", "--from", `${SOURCE_MAJOR - 1}.8.1`], SOURCE_MAJOR - 1);
  });

  it("is not refused from the source major on", async () => {
    await projectWithDescribeBeforeStrict();
    for (const argv of [["check"], ["check", "--from", `${SOURCE_MAJOR}.0.0`]])
      expect((await run(argv)).code, argv.join(" ")).not.toBe(2);
  });
});

describe("the engine major", () => {
  it("equals the major of this package and gives the dependency range", async () => {
    const pkg = boundaryCast<{ version: string }>(JSON.parse(await readFile(PACKAGE_JSON, "utf8")), "json");
    expect(ENGINE_MAJOR).toBe(Number(pkg.version.split(".")[0]));
    expect(KESTREL_RANGE).toBe(`^${ENGINE_MAJOR}.0.0`);
  });
});
