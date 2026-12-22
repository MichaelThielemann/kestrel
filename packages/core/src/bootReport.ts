import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BootWarning } from "./bootWarning.ts";

/** The environment variable that makes a host write the report of its boot into the file it names. */
export const BOOT_REPORT_ENV = "KESTREL_BOOT_REPORT";

/** The environment variable that makes `start()` leave the scheduler and the event consumers off, so a start of a copy of the data runs nothing in the background. */
export const LOCAL_START_ENV = "KESTREL_LOCAL_START";

/** What a host writes into the file {@link BOOT_REPORT_ENV} names: the module warnings of its boot. */
export interface BootReport {
  schema: 1;
  warnings: Array<{ module: string; check: string; message: string; stopsDeploy: boolean }>;
}

/**
 * Writes the module warnings of a boot into the file the variable {@link BOOT_REPORT_ENV} names in `env`; without the
 * variable it does nothing. A host calls it after `boot()` and before it answers its readiness check. The report holds
 * an empty `warnings` list when the boot warned of nothing, and a failure to write throws.
 */
export function writeBootReport(warnings: readonly BootWarning[], env: NodeJS.ProcessEnv = process.env): void {
  const file = env[BOOT_REPORT_ENV];
  if (file === undefined || file === "") return;
  const report: BootReport = {
    schema: 1,
    warnings: warnings.flatMap((warning) => (warning.code === "module-warning" ? [{ module: warning.module, check: warning.check, message: warning.message, stopsDeploy: warning.stopsDeploy === true }] : [])),
  };
  mkdirSync(dirname(file), { recursive: true });
  const partial = `${file}.${String(process.pid)}.tmp`;
  writeFileSync(partial, `${JSON.stringify(report, null, 2)}\n`);
  renameSync(partial, file);
}
