import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";

/**
 * Throws the boot error `local-start-without-database` of `module` when the database `file` does not exist. A module
 * that restores the database from a copy elsewhere calls it in the `setup()` of a local start (`deps.localStart`): such
 * a start runs on a copy of the data, so a missing file means that the deployed app was started as a local one.
 */
export function requireLocalStartDatabase(file: string, module: string): void {
  const path = resolve(file);
  if (existsSync(path)) return;
  throw new KestrelBootError(
    module,
    `this is a local start (KESTREL_LOCAL_START or boot({ localStart })) and there is no database at ${path}: a local start restores none, so the app would start empty, and what is saved then reaches no replica and no backup; start the deployed app without either, or put a copy of the database there for a local start`,
    "local-start-without-database",
  );
}
