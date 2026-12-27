import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Kestrel } from "./boot.ts";
import type { NamedTables } from "./localStart.ts";

/** The environment variable that makes a host write the report of its boot into the file it names. */
export const BOOT_REPORT_ENV = "KESTREL_BOOT_REPORT";

/** What a host writes into the file {@link BOOT_REPORT_ENV} names: whether the start is a local one, the tables its modules name, and the module warnings of its boot. */
export interface BootReport {
  schema: 1;
  /** Whether `boot()` was told that this is a local start; a tool that asked for one goes on only when it is true. */
  localStart: boolean;
  /** The tables each module names as instance state, and those it names as the result of its work (`settled`); a tool that updates or rolls back the release judges a table no module names as stored content. */
  namedTables: NamedTables[];
  /** The names of the events a local start raised that no consumer gets, left out when there are none. */
  undelivered?: string[];
  warnings: Array<{ module: string; check: string; message: string; hint?: string; stopsDeploy: boolean }>;
}

/**
 * Writes the report of the boot of `kestrel` into the file the variable {@link BOOT_REPORT_ENV} names in `env`; without
 * the variable it does nothing. A host calls it after `boot()` and before it answers its readiness check. The report holds
 * an empty `warnings` list when the boot warned of nothing, and a failure to write throws.
 */
export function writeBootReport(
  kestrel: Pick<Kestrel, "localStart" | "warnings"> & Partial<Pick<Kestrel, "namedTables" | "undelivered">>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = env[BOOT_REPORT_ENV];
  if (file === undefined || file === "") return;
  const undelivered = [...(kestrel.undelivered ?? [])];
  const report: BootReport = {
    schema: 1,
    localStart: kestrel.localStart,
    namedTables: [...(kestrel.namedTables ?? [])],
    ...(undelivered.length === 0 ? {} : { undelivered }),
    warnings: kestrel.warnings.flatMap((warning) =>
      warning.code === "module-warning"
        ? [
            {
              module: warning.module,
              check: warning.check,
              message: warning.message,
              ...(warning.hint === undefined ? {} : { hint: warning.hint }),
              stopsDeploy: warning.stopsDeploy === true,
            },
          ]
        : [],
    ),
  };
  mkdirSync(dirname(file), { recursive: true });
  const partial = `${file}.${String(process.pid)}.tmp`;
  writeFileSync(partial, `${JSON.stringify(report, null, 2)}\n`);
  renameSync(partial, file);
}
