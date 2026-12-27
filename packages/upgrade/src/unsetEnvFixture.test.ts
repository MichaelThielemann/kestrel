import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { runCli } from "./cli-run.ts";
import type { UpgradeReport } from "./report.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "..", "__fixtures__", "unset-env-6.0");
const ROUTED = join(HERE, "..", "__fixtures__", "routed-6.0");

async function check(root: string, extra: readonly string[] = []): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await runCli(["check", "--root", root, ...extra], {
    stdout: (line) => lines.push(line),
    stderr: () => undefined,
    forceInstalledMajor: 6,
  });
  return { code, out: lines.join("\n") };
}

const NAMES = [
  "KESTREL_FIXTURE_BRACKET",
  "KESTREL_FIXTURE_DESTRUCTURED",
  "KESTREL_FIXTURE_IMPORTED",
  "KESTREL_FIXTURE_SET",
  "KESTREL_FIXTURE_SPREAD",
];
afterEach(() => {
  for (const name of NAMES) delete process.env[name];
});

describe("kestrel upgrade check names the environment variables the project's config reads and that are not set", () => {
  it("warns once with every unset name sorted and the file it was read in, and does not fail the run", async () => {
    const { code, out } = await check(FIXTURE, ["--json"]);
    const report = boundaryCast<UpgradeReport>(JSON.parse(out), "json");
    const findings = report.findings.filter((f) => f.rule === "config/unset-env");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ severity: "warning", tier: "load", fix: { kind: "none" } });
    expect(findings[0]?.message).toContain(
      "KESTREL_FIXTURE_BRACKET (kestrel.config.ts), KESTREL_FIXTURE_DESTRUCTURED (kestrel.config.ts), KESTREL_FIXTURE_IMPORTED (lib/origin.ts), KESTREL_FIXTURE_SET (kestrel.config.ts), KESTREL_FIXTURE_SPREAD (kestrel.config.ts)",
    );
    expect(findings[0]?.message).toContain("the result holds only for this assignment of the variables");
    expect(report.summary.warning).toBeGreaterThanOrEqual(1);
    expect(code).toBe(0);
  });

  it("leaves a variable that has a value out of the warning", async () => {
    process.env.KESTREL_FIXTURE_SET = "1";
    process.env.KESTREL_FIXTURE_SPREAD = "127.0.0.1";
    const { out } = await check(FIXTURE, ["--json"]);
    const message =
      boundaryCast<UpgradeReport>(JSON.parse(out), "json").findings.find((f) => f.rule === "config/unset-env")
        ?.message ?? "";
    expect(message).not.toContain("KESTREL_FIXTURE_SET");
    expect(message).not.toContain("KESTREL_FIXTURE_SPREAD");
    expect(message).toContain("KESTREL_FIXTURE_BRACKET");
  });

  it("raises no warning once every variable has a value", async () => {
    Object.assign(process.env, {
      KESTREL_FIXTURE_BRACKET: "1",
      KESTREL_FIXTURE_DESTRUCTURED: "4001",
      KESTREL_FIXTURE_IMPORTED: "http://127.0.0.1:4001",
      KESTREL_FIXTURE_SET: "1",
      KESTREL_FIXTURE_SPREAD: "127.0.0.1",
    });
    const { code, out } = await check(FIXTURE, ["--json"]);
    expect(
      boundaryCast<UpgradeReport>(JSON.parse(out), "json").findings.some((f) => f.rule === "config/unset-env"),
    ).toBe(false);
    expect(code).toBe(0);
  });

  it("prints the warning in the human report", async () => {
    const { out } = await check(FIXTURE);
    expect(out).toMatch(/warning\s+config\/unset-env/);
    expect(out).toContain("KESTREL_FIXTURE_BRACKET (kestrel.config.ts)");
  });

  it("fails the run on the warning only when --fail-on warning asks for it", async () => {
    expect((await check(FIXTURE, ["--fail-on", "warning"])).code).toBe(1);
    expect((await check(FIXTURE, ["--fail-on", "error"])).code).toBe(0);
  });

  it("leaves the report of a project that reads no environment variable without the warning", async () => {
    const { code, out } = await check(ROUTED, ["--json"]);
    expect(
      boundaryCast<UpgradeReport>(JSON.parse(out), "json").findings.some((f) => f.rule === "config/unset-env"),
    ).toBe(false);
    expect(code).toBe(0);
  });

  it("puts process.env back after the run", async () => {
    const before = process.env;
    await check(FIXTURE, ["--json"]);
    expect(process.env).toBe(before);
  });
});
