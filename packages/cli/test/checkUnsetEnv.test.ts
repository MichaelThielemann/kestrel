import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { CheckReport } from "../src/commands/check.ts";
import { copyProject, FIXTURES, MINIMAL, removeDir, runCli } from "./harness.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function report(stdout: string): CheckReport {
  return boundaryCast<CheckReport>(JSON.parse(stdout), "json");
}

function unsetEnvWarnings(parsed: CheckReport): CheckReport["warnings"] {
  return parsed.warnings.filter((w) => w.code === "config/unset-env");
}

function project(label: string): string {
  const dir = copyProject(`${FIXTURES}/unset-env`, label);
  dirs.push(dir);
  return dir;
}

describe(
  "kestrel check names the environment variables the project's config reads and that are not set",
  { timeout: 60_000 },
  () => {
    it("adds one warning entry to the --json report with the sorted names and their files, and exits 0", async () => {
      const dir = project("unset-env-json");
      const result = await runCli(["check", "--json", "--root", dir], {});
      expect(result.code).toBe(0);
      const parsed = report(result.stdout);
      const warnings = unsetEnvWarnings(parsed);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        code: "config/unset-env",
        variables: [
          { name: "KESTREL_FIXTURE_BRACKET", files: ["kestrel.config.ts"] },
          { name: "KESTREL_FIXTURE_DESTRUCTURED", files: ["kestrel.config.ts"] },
          { name: "KESTREL_FIXTURE_IMPORTED", files: ["lib/origin.ts"] },
          { name: "KESTREL_FIXTURE_SET", files: ["kestrel.config.ts"] },
          { name: "KESTREL_FIXTURE_SPREAD", files: ["kestrel.config.ts"] },
        ],
      });
      expect(parsed).toMatchObject({ schema: 1, errors: [], issues: [] });
    });

    it("prints the warning in the human report with the names and the caveat", async () => {
      const dir = project("unset-env-human");
      const result = await runCli(["check", "--root", dir], {});
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/^warning\s+config\/unset-env$/m);
      expect(result.stdout).toContain(
        "KESTREL_FIXTURE_BRACKET (kestrel.config.ts), KESTREL_FIXTURE_DESTRUCTURED (kestrel.config.ts), KESTREL_FIXTURE_IMPORTED (lib/origin.ts)",
      );
      expect(result.stdout).toContain("the result holds only for this assignment of the variables");
      expect(result.stdout).toMatch(/1 problems: 0 errors, 1 warning\b/);
    });

    it("leaves a variable that has a value out of the warning, and drops the warning when all have one", async () => {
      const dir = project("unset-env-set");
      const some = await runCli(["check", "--json", "--root", dir], {
        env: { KESTREL_FIXTURE_SET: "1", KESTREL_FIXTURE_SPREAD: "127.0.0.1" },
      });
      const names = unsetEnvWarnings(report(some.stdout)).flatMap((w) =>
        "variables" in w ? w.variables.map((v) => v.name) : [],
      );
      expect(names).toEqual(["KESTREL_FIXTURE_BRACKET", "KESTREL_FIXTURE_DESTRUCTURED", "KESTREL_FIXTURE_IMPORTED"]);
      const all = await runCli(["check", "--json", "--root", dir], {
        env: {
          KESTREL_FIXTURE_BRACKET: "1",
          KESTREL_FIXTURE_DESTRUCTURED: "4001",
          KESTREL_FIXTURE_IMPORTED: "http://127.0.0.1:4001",
          KESTREL_FIXTURE_SET: "1",
          KESTREL_FIXTURE_SPREAD: "127.0.0.1",
        },
      });
      expect(all.code).toBe(0);
      expect(report(all.stdout).warnings).toEqual([]);
    });

    it("fails the run on the warning only with --fail-on warning", async () => {
      const dir = project("unset-env-fail-on");
      expect((await runCli(["check", "--root", dir, "--fail-on", "error"], {})).code).toBe(0);
      expect((await runCli(["check", "--root", dir, "--fail-on", "warning"], {})).code).toBe(1);
    });

    it("leaves the report of a project that reads no environment variable without the warning", async () => {
      const dir = copyProject(MINIMAL, "unset-env-minimal");
      dirs.push(dir);
      const json = await runCli(["check", "--json"], { cwd: dir });
      expect(json.code).toBe(0);
      expect(unsetEnvWarnings(report(json.stdout))).toEqual([]);
      const human = await runCli(["check"], { cwd: dir });
      expect(human.stdout).not.toContain("config/unset-env");
    });
  },
);
