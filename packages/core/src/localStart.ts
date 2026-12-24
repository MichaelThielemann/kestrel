import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { KestrelBootError } from "./errors.ts";

/** The environment variable a tool sets for a start of the release on a copy of the data, which a host reads with {@link localStartRequested} and hands to `boot()` as `localStart`. */
export const LOCAL_START_ENV = "KESTREL_LOCAL_START";

/** Whether `env` asks for a local start: the variable {@link LOCAL_START_ENV} is `1`. */
export function localStartRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[LOCAL_START_ENV] === "1";
}

/**
 * Throws the boot error `local-start-without-database` of `module` when `file` does not exist. A module that restores
 * the database from a copy elsewhere calls it in the `setup()` of a local start: such a start runs on a copy of the
 * data, so a missing file means that the variable is set on the deployed app by mistake.
 */
export function requireLocalStartDatabase(module: string, file: string): void {
  const path = resolve(file);
  if (existsSync(path)) return;
  throw new KestrelBootError(
    module,
    `${LOCAL_START_ENV} is set and there is no database at ${path}: a local start restores none, so the app would start empty, and what is saved then reaches no replica and no backup; unset ${LOCAL_START_ENV} on the deployed app, or put a copy of the database there for a local start`,
    "local-start-without-database",
  );
}
