import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DatabaseCheck, DatabaseCheckResult } from "./types.ts";

const CLI_PACKAGE = "@michaelthielemann/kestrel-cli";
const MAX_REPORT_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 10 * 60 * 1000;

function cliManifest(releaseRoot: string): string | null {
  for (let dir = resolve(releaseRoot); ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", CLI_PACKAGE, "package.json");
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir) return null;
  }
}

function cliEntry(releaseRoot: string): string | null {
  const manifest = cliManifest(releaseRoot);
  if (manifest === null) return null;
  try {
    const bin: unknown = Reflect.get(Object(JSON.parse(readFileSync(manifest, "utf8"))), "bin");
    const named: unknown = Reflect.get(Object(bin), "kestrel");
    const entry = typeof bin === "string" ? bin : named;
    return typeof entry === "string" ? join(dirname(manifest), entry) : null;
  } catch {
    return null;
  }
}

const arrayOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === "string" ? value : "");

function resultOf(stdout: string, stderr: string): DatabaseCheckResult {
  let report: unknown;
  try {
    report = JSON.parse(stdout);
  } catch {
    return { problems: [], refusal: `the release's kestrel command printed no report${stderr.trim() === "" ? "" : `: ${stderr.trim()}`}` };
  }
  const refused = [...arrayOf(Reflect.get(Object(report), "issues")).map((issue) => text(Reflect.get(Object(issue), "message"))), ...arrayOf(Reflect.get(Object(report), "errors")).map((e) => `${text(Reflect.get(Object(e), "code"))}: ${text(Reflect.get(Object(e), "reason"))}`)];
  if (refused.length > 0) return { problems: [], refusal: refused.join("; ") };
  const problems = arrayOf(Reflect.get(Object(Reflect.get(Object(report), "db")), "problems")).map((p) => ({ module: text(Reflect.get(Object(p), "module")), check: text(Reflect.get(Object(p), "check")), message: text(Reflect.get(Object(p), "message")) }));
  return { problems, refusal: null };
}

/**
 * The check of a database copy built from the release's own `kestrel` command line under `releaseRoot`: it runs
 * `kestrel check --db <copy> --json` there, so the release is started on the copy with the sandbox and the check the
 * command line applies to a project. The command gets `PATH` and `env`, never a variable of this process, so it sees no
 * credential of the tool. Null when the release does not install the command line.
 */
export function releaseDatabaseCheck(releaseRoot: string, env: Readonly<Record<string, string>> = {}): DatabaseCheck | null {
  const entry = cliEntry(releaseRoot);
  if (entry === null) return null;
  return (database) =>
    new Promise<DatabaseCheckResult>((resolve) => {
      execFile(process.execPath, [entry, "check", "--json", "--root", releaseRoot, "--db", database], { cwd: releaseRoot, maxBuffer: MAX_REPORT_BYTES, timeout: TIMEOUT_MS, env: { ...(process.env.PATH === undefined ? {} : { PATH: process.env.PATH }), ...env } }, (error, stdout, stderr) => {
        if (error !== null && stdout.trim() === "") resolve({ problems: [], refusal: `the release's kestrel command could not run${stderr.trim() === "" ? `: ${error.message}` : `: ${stderr.trim()}`}` });
        else resolve(resultOf(stdout, stderr));
      });
    });
}
