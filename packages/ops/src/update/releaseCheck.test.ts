import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { releaseDatabaseCheck } from "./releaseCheck.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function release(script: string | null): string {
  const root = mkdtempSync(join(tmpdir(), "kestrel-cli-copy-"));
  dirs.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "project", private: true }));
  if (script !== null) {
    const pkg = join(root, "node_modules", "@michaelthielemann", "kestrel-cli");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@michaelthielemann/kestrel-cli", version: "7.0.0", bin: { kestrel: "./cli.mjs" } }));
    writeFileSync(join(pkg, "cli.mjs"), script);
  }
  return root;
}

const PROBLEM = { module: "probe/module", check: "probe-check", message: "a stored thing is not declared any more", severity: "error" };

describe("the database check built from the release's own command line", () => {
  it("has none when the release does not install the command line", () => {
    expect(releaseDatabaseCheck(release(null))).toBeNull();
  });

  it("runs kestrel check --db on the copy in the release and returns the problems it reports", async () => {
    const root = release(`const a = process.argv.slice(2); process.stdout.write(JSON.stringify({ args: a, errors: [], issues: [], db: { file: a[a.indexOf("--db") + 1], problems: [${JSON.stringify(PROBLEM)}] } })); process.exitCode = 1;`);
    const check = releaseDatabaseCheck(root);
    const result = await check?.("/data/copy.db");
    expect(result).toEqual({ problems: [{ module: "probe/module", check: "probe-check", message: PROBLEM.message }], refusal: null });
  });

  it("passes the copy, the release root and --json to the command", async () => {
    const root = release(`const a = process.argv.slice(2); process.stdout.write(JSON.stringify({ errors: [], issues: [], db: { file: "x", problems: [{ module: a.join(" "), check: "c", message: process.cwd() }] } }));`);
    const result = await releaseDatabaseCheck(root)?.("/data/copy.db");
    expect(result?.problems[0]?.module).toBe(`check --json --root ${root} --db /data/copy.db`);
  });

  it("answers no problem for a clean report", async () => {
    const root = release(`process.stdout.write(JSON.stringify({ errors: [], issues: [], db: { file: "x", problems: [] } }));`);
    expect(await releaseDatabaseCheck(root)?.("/d.db")).toEqual({ problems: [], refusal: null });
  });

  it("refuses when the release reports a boot error", async () => {
    const root = release(`process.stdout.write(JSON.stringify({ errors: [{ code: "setup-failed", reason: "no" }], issues: [], db: { file: "x", problems: [] } })); process.exitCode = 1;`);
    expect((await releaseDatabaseCheck(root)?.("/d.db"))?.refusal).toContain("setup-failed: no");
  });

  it("refuses with what the command wrote when it could not run", async () => {
    const root = release(`process.stderr.write("kestrel check: --db needs a file\\n"); process.exitCode = 2;`);
    expect((await releaseDatabaseCheck(root)?.("/d.db"))?.refusal).toContain("--db needs a file");
  });

  it("refuses when the command prints no report", async () => {
    const root = release(`process.stdout.write("not json");`);
    expect((await releaseDatabaseCheck(root)?.("/d.db"))?.refusal).toContain("no report");
  });
});
