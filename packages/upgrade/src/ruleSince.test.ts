import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { runCli } from "./cli-run.ts";
import type { LoadResult, Rule, SourceRule, UpgradePlugin } from "./plugin.ts";
import type { UpgradeReport } from "./report.ts";
import { ENGINE_MAJOR, KESTREL_RANGE } from "./ruleHelpers.ts";
import { DEFAULT_RULES } from "./rules.ts";

const PACKAGE_JSON = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kestrel-upgrade-since-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function run(argv: readonly string[], plugins: readonly UpgradePlugin[] = []): Promise<{ code: number; report?: UpgradeReport; stderr: string[] }> {
  const lines: string[] = [];
  const stderr: string[] = [];
  const code = await runCli([argv[0]!, "--root", dir, "--json", ...argv.slice(1)], { stdout: (line) => lines.push(line), stderr: (line) => stderr.push(line), plugins });
  return lines.length === 0 ? { code, stderr } : { code, report: boundaryCast<UpgradeReport>(JSON.parse(lines.join("\n")), "json"), stderr };
}

function rulesOf(report: UpgradeReport | undefined): string[] {
  return (report?.findings ?? []).map((f) => f.rule);
}

const JUMP_RULE = "zod/record-key";

async function projectWithZod3Record(): Promise<void> {
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: {} }));
  await writeFile(join(dir, "schema.ts"), 'import { z } from "zod";\nexport const tags = z.record(z.string());\n');
}

function hostProject(): LoadResult {
  return {
    project: { input: { config: { modules: [], triggers: [] }, modules: [], pipelines: [] }, kind: "host", configFile: join(dir, "host.config.ts"), moduleFiles: new Map(), pipelineFiles: [] },
    issues: [],
  };
}

function hostRule(id: string, since?: string): SourceRule {
  return {
    id,
    needs: "source",
    ...(since === undefined ? {} : { since }),
    check: () => [{ id, rule: id, severity: "info", tier: "source", where: {}, message: id, suggestion: "n/a", fix: { kind: "none" }, docs: "n/a" }],
  };
}

function hostPlugin(rules: readonly Rule[]): UpgradePlugin {
  return { kind: "host", detect: () => true, load: () => Promise.resolve(hostProject()), rules };
}

describe("since on the built-in rules", () => {
  it("runs a rule with since on every check without --from", async () => {
    await projectWithZod3Record();
    const { report } = await run(["check"]);
    expect(rulesOf(report)).toContain(JUMP_RULE);
  });

  it("runs a rule with since when --from is below it", async () => {
    await projectWithZod3Record();
    for (const from of ["5.8.1", "6.0.0-rc.1"]) {
      const { report } = await run(["check", "--from", from]);
      expect(rulesOf(report)).toContain(JUMP_RULE);
    }
  });

  it("skips a rule with since when --from is at or above it", async () => {
    await projectWithZod3Record();
    for (const from of ["6.0.0", "6.0.1", "6.1.0-rc.1"]) {
      const { report } = await run(["check", "--from", from]);
      expect(rulesOf(report)).not.toContain(JUMP_RULE);
    }
  });

  it("filters the fix command the same way", async () => {
    await projectWithZod3Record();
    expect(rulesOf((await run(["fix"])).report)).toContain(JUMP_RULE);
    expect(rulesOf((await run(["fix", "--from", "6.0.1"])).report)).not.toContain(JUMP_RULE);
  });

  it("keeps the rules without since under --from", async () => {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: { "@michaelthielemann/kestrel": "^5.8.1" } }));
    const { report } = await run(["check", "--from", "6.0.1"]);
    expect(rulesOf(report)).toContain("deps/kestrel-range");
  });

  it("refuses a --from that is not a version", async () => {
    await projectWithZod3Record();
    for (const argv of [["check", "--from", "six"], ["check", "--from"], ["fix", "--from", "6.1"], ["check", "--from-host", "latest"]]) {
      const { code, report, stderr } = await run(argv);
      expect(code).toBe(2);
      expect(report).toBeUndefined();
      expect(stderr.join("\n")).toMatch(/--from(-host)? needs a version such as 6\.0\.1/);
    }
  });

  it("warns about a --from above the engine's major and still runs", async () => {
    await projectWithZod3Record();
    const { report } = await run(["check", "--from", `${ENGINE_MAJOR + 1}.0.0`]);
    const warning = report?.findings.find((f) => f.rule === "upgrade/from");
    expect(warning?.severity).toBe("warning");
    expect(warning?.message).toContain(`major above this engine's ${ENGINE_MAJOR}`);
    expect(warning?.id).toBe("upgrade/from:from-major");
  });

  it("warns about a --from-host when no host plugin owns the project", async () => {
    await projectWithZod3Record();
    const { report } = await run(["check", "--from-host", "3.0.1"]);
    expect(report?.findings.find((f) => f.rule === "upgrade/from")?.message).toContain("no host plugin owns this project");
    expect(rulesOf(report)).toContain(JUMP_RULE);
  });

  it("gives every built-in since a valid version within the engine's major", () => {
    for (const rule of DEFAULT_RULES) {
      if (rule.since === undefined) continue;
      expect(rule.since, rule.id).toMatch(/^\d+\.\d+\.\d+$/);
      expect(Number(rule.since.split(".")[0]), rule.id).toBeLessThanOrEqual(ENGINE_MAJOR);
    }
  });

  it("marks only the 5.8 -> 6.0 rules with since and leaves the version-independent ones without", () => {
    const withSince = new Map(DEFAULT_RULES.filter((r) => r.since !== undefined).map((r) => [r.id, r.since]));
    for (const id of ["steps/removed", JUMP_RULE, "zod/object-default", "imports/removed-export", "imports/contract-helpers", "delivery/export-llms", "delivery/site-url"]) expect(withSince.get(id), id).toBe("6.0.0");
    for (const id of ["deps/kestrel-range", "scripts/kestrel-binaries", "zod/describe-order", "offer/event-queue", "authz/anonymous-read-only", "runtime/single-process"]) expect(withSince.has(id), id).toBe(false);
  });
});

describe("since on a plugin's rules", () => {
  it("runs every plugin rule without --from-host, even under --from", async () => {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: {} }));
    const { report } = await run(["check", "--from", "6.0.1"], [hostPlugin([hostRule("host/old", "3.0.0"), hostRule("host/any")])]);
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

describe("docs/upgrading.md", () => {
  it("lists exactly the built-in rules that carry since", async () => {
    const docs = await readFile(join(dirname(PACKAGE_JSON), "..", "..", "docs", "upgrading.md"), "utf8");
    const listed = /are the ones for the 5\.8 -> 6\.0 jump:([\s\S]*?)\. The others run/.exec(docs)?.[1] ?? "";
    const ids = [...listed.matchAll(/`([a-z]+\/[a-z0-9-]+)`/g)].map((m) => m[1]).sort();
    expect(ids).toEqual(DEFAULT_RULES.filter((r) => r.since !== undefined).map((r) => r.id).sort());
  });
});

describe("the engine major", () => {
  it("equals the major of this package and gives the dependency range", async () => {
    const pkg = boundaryCast<{ version: string }>(JSON.parse(await readFile(PACKAGE_JSON, "utf8")), "json");
    expect(ENGINE_MAJOR).toBe(Number(pkg.version.split(".")[0]));
    expect(KESTREL_RANGE).toBe(`^${ENGINE_MAJOR}.0.0`);
  });
});
