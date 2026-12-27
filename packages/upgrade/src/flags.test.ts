import { cp, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { runCli } from "./cli-run.ts";
import { FLAGS } from "./flags.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "__fixtures__", "minimal-6.0");

const cleanup: string[] = [];
afterEach(async () => {
  for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function run(argv: string[], root = FIXTURE): Promise<{ code: number; errors: string[] }> {
  const errors: string[] = [];
  const code = await runCli(
    argv.map((a) => (a === "<root>" ? root : a)),
    { stdout: () => undefined, stderr: (l) => errors.push(l), isInteractive: false },
  );
  return { code, errors };
}

describe("flags a command does not act on", () => {
  it("run the same as without the flag and warn naming it", async () => {
    const baseline = await run(["check", "--root", "<root>", "--json"]);
    expect(baseline.errors).toEqual([]);
    const cases: Array<[string[], string]> = [
      [["--bogus"], '--bogus is not a flag of "check"; ignored'],
      [["--entry"], "--entry needs a value; ignored"],
      [["--fail-on", "fatal"], '--fail-on "fatal" is not error, warning or info; using error'],
      [["--fail-on=warning"], "--fail-on=warning is ignored"],
      [["--answers", "a.json"], '--answers is not a flag of "check"; ignored'],
    ];
    for (const [extra, message] of cases) {
      const result = await run(["check", "--root", "<root>", "--json", ...extra]);
      expect(result.errors.join("\n"), extra.join(" ")).toContain(message);
      expect(result.code, extra.join(" ")).toBe(baseline.code);
    }
  });

  it("point an = form at the spelling with a space", async () => {
    const fix = await run(["fix", "--root", "<root>", "--json", "--answers=a.json"]);
    expect(fix.errors.join("\n")).toContain("write --answers <value> with a space");
  });

  it("flag --plan as unknown for fix", async () => {
    const result = await run(["fix", "--root", "<root>", "--json", "--plan"]);
    expect(result.errors.join("\n")).toContain('--plan is not a flag of "fix"; ignored');
  });

  it("leave --write=no from writing anything", async () => {
    const root = tempDir("kestrel-upgrade-flags-");
    cleanup.push(root);
    await cp(FIXTURE, root, { recursive: true });
    const before = await readFile(join(root, "kestrel.config.ts"), "utf8");
    const result = await run(["fix", "--root", "<root>", "--write=no", "--yes", "--allow-dirty", "--json"], root);
    expect(result.errors.join("\n")).toContain("--write=no is ignored");
    expect(await readFile(join(root, "kestrel.config.ts"), "utf8")).toBe(before);
  });

  it("warn about nothing in a call with only known flags", async () => {
    const result = await run(["check", "--root", "<root>", "--json", "--fail-on", "warning", "--run-setup", "x"]);
    expect(result.errors.filter((l) => l.startsWith("warning:"))).toEqual([]);
  });
});

describe("the flag table", () => {
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "cli-run.ts"), "utf8");
  const literals = (text: string): string[] =>
    [...text.matchAll(/(?:stringFlag|boolFlag)\(args, "([a-z-]+)"\)|args\.repeated\.get\("([a-z-]+)"\)/g)].map(
      (m) => m[1] ?? m[2]!,
    );
  const bodyOf = (name: string): string => {
    const start = source.indexOf(`async function ${name}(`);
    expect(start, name).toBeGreaterThanOrEqual(0);
    const end = source.slice(start + 1).search(/\n(?:export )?(?:async )?function /);
    return source.slice(start, end < 0 ? undefined : start + 1 + end);
  };
  const known = (command: string): Set<string> => new Set([...FLAGS[command]!.value, ...FLAGS[command]!.bool]);

  it.each([
    ["check", "runCheck"],
    ["fix", "runFix"],
    ["data", "runData"],
    ["migrate", "runMigrate"],
  ])("covers every flag %s reads", (command, fn) => {
    const read = literals(bodyOf(fn));
    expect(read.length).toBeGreaterThan(1);
    for (const name of read) expect(known(command).has(name), `${command} reads --${name}`).toBe(true);
  });

  it("covers the flags the shared helpers read for check and fix", () => {
    const shared = literals(source.replace(/async function run(?:Check|Fix|Data|Migrate)\([\s\S]*?\n}\n/g, ""));
    for (const name of shared)
      for (const command of ["check", "fix"]) expect(known(command).has(name), `${command} reads --${name}`).toBe(true);
  });
});
