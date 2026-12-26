import { copyFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { NamedTables } from "@michaelthielemann/kestrel";
import { createDirectorySync } from "@michaelthielemann/kestrel-contracts/helpers/directory";
import { OpsError } from "../errors.ts";
import { fixedText, literal } from "../redact.ts";
import { answeredByAnother, BOOT_REPORT_ENV, LOCAL_BOOT_HINT, startLocally, type LocalStart } from "./contentMigrations.ts";
import type { DatabaseCheck, DatabaseCheckResult, DatabaseProblem, UpdateContext } from "./types.ts";

/** The refusal of a command that needs `update.localBoot` and finds none. */
export function noLocalBoot(envName: string): OpsError {
  return new OpsError(fixedText`update.localBoot of ${literal(envName)} names no local start of the release, which update prepare and deploy need to check the stored data against what the release declares`, 2, "update.localBoot", { hint: LOCAL_BOOT_HINT });
}

const REPORT_FIX = "its host must write the report: kestrel start and the server of a host package of kestrel 7 do, and a server entry of your own passes localStart: localStartRequested() to boot() and calls writeBootReport(kestrel) of @michaelthielemann/kestrel after it";

const NOT_LOCAL = "the boot report of the release does not say that this is a local start: its host does not pass localStart to boot(), so the scheduler, the event consumers and the modules ran as on the deployed app. When the configuration names the store of the deployed app, the replica there can hold a newer generation made from the copy, which a start of the deployed app on an empty disk restores; run a pipeline with the step replication.snapshot on the deployed app before it restarts, then pass localStart: localStartRequested() to boot() in the host";

function problemsOf(report: string): DatabaseProblem[] | "not-local" | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(report);
  } catch {
    return null;
  }
  const warnings: unknown = Reflect.get(Object(parsed), "warnings");
  if (Reflect.get(Object(parsed), "schema") !== 1 || !Array.isArray(warnings)) return null;
  if (Reflect.get(Object(parsed), "localStart") !== true) return "not-local";
  const out: DatabaseProblem[] = [];
  for (const warning of warnings) {
    if (Reflect.get(Object(warning), "stopsDeploy") !== true) continue;
    const module: unknown = Reflect.get(Object(warning), "module");
    const check: unknown = Reflect.get(Object(warning), "check");
    const message: unknown = Reflect.get(Object(warning), "message");
    if (typeof module !== "string" || typeof check !== "string" || typeof message !== "string") return null;
    const hint: unknown = Reflect.get(Object(warning), "hint");
    out.push({ module, check, message, ...(typeof hint === "string" ? { hint } : {}) });
  }
  return out;
}

const names = (value: unknown): string[] => (Array.isArray(value) ? value.filter((name) => typeof name === "string") : []);

function namedTables(report: string): NamedTables[] {
  const named: unknown = Reflect.get(Object(JSON.parse(report)), "namedTables");
  if (!Array.isArray(named)) return [];
  return named.flatMap((item: unknown) => {
    const module: unknown = Reflect.get(Object(item), "module");
    return typeof module === "string" ? [{ module, instanceState: names(Reflect.get(Object(item), "instanceState")), settled: names(Reflect.get(Object(item), "settled")) }] : [];
  });
}

/**
 * The check of a database copy by the release itself: starts the release through `update.localBoot` on a throw-away
 * copy of `database`, with the variable {@link BOOT_REPORT_ENV} naming the file its host writes the warnings of its
 * boot into, and reads that file once the start is ready. `database` stays as it is, and the result names the started
 * copy, which holds until the next check of the run. A start that ends before it is ready, a release that wrote no
 * report, or a report that does not say that the start is a local one is the refusal.
 */
export function localBootCheck(context: () => UpdateContext): DatabaseCheck {
  return async (database): Promise<DatabaseCheckResult> => {
    const ctx = context();
    const boot = ctx.update.localBoot;
    if (boot === undefined) throw noLocalBoot(ctx.envName);
    const dir = ctx.workspace.path("database-check");
    rmSync(dir, { recursive: true, force: true });
    createDirectorySync(dir);
    const copy = join(dir, "db.sqlite");
    copyFileSync(database, copy);
    let start: LocalStart;
    try {
      start = await startLocally(ctx, boot, { database: copy, blobsDir: join(dir, "blobs"), element: "database-check" });
    } catch (error) {
      if (error instanceof OpsError && error.exitCode === 1) return { problems: [], refusal: error.message, ...(error.hint === undefined ? {} : { hint: error.hint }) };
      throw error;
    }
    let written: string;
    try {
      written = readFileSync(start.report, "utf8");
    } catch {
      const foreign = await answeredByAnother(start);
      if (foreign !== null) return { problems: [], refusal: `the release ended without writing its boot report: ${foreign}; run the command again, which starts the release on another port; when it fails the same way, ${REPORT_FIX}` };
      return { problems: [], refusal: `the release became ready without writing its boot report to the file ${BOOT_REPORT_ENV} names; ${REPORT_FIX}` };
    }
    const problems = problemsOf(written);
    if (problems === "not-local") return { problems: [], refusal: NOT_LOCAL };
    if (problems === null) return { problems: [], refusal: `the boot report of the release is not a report of schema 1` };
    return { problems, refusal: null, started: { file: copy, named: namedTables(written), bootMs: start.bootMs } };
  };
}
