import type { ModuleDefinition } from "./defineModule.ts";
import { thrownMessage } from "./errorData.ts";
import { KestrelBootError } from "./errors.ts";
import { logWarn, type Logger } from "./logger.ts";

/** The environment variable a tool sets for a start of the release on a copy of the data, which a host reads with {@link localStartRequested} and hands to `boot()` as `localStart`. */
export const LOCAL_START_ENV = "KESTREL_LOCAL_START";

const NOTICE_MS = 5000;

/** Whether `env` asks for a local start: the variable {@link LOCAL_START_ENV} is `1`. */
export function localStartRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[LOCAL_START_ENV] === "1";
}

/** What a tool that starts the release on a copy of the data reads of the booted instance; see `writeBootReport`. */
export interface StartFacts {
  /** Whether this is a local start: `boot()` got `localStart: true`. */
  localStart: boolean;
  /** The tables that hold only instance state, as the modules name them in `instanceState`. */
  instanceStateTables: readonly string[];
}

/** The {@link StartFacts} of an instance that boots `modules`. */
export function startFacts(localStart: boolean | undefined, modules: readonly ModuleDefinition[]): StartFacts {
  return { localStart: localStart === true, instanceStateTables: [...new Set(modules.flatMap((mod) => Object.keys(mod.instanceState ?? {})))] };
}

/**
 * Waits until the work of `modules` beside the running server is done (`settled`), one module after another. It sets no
 * limit, since only the tool that asked for the local start knows how long that may take; a module it still waits for after
 * a few seconds is named in a warning. Throws the boot error `settle-failed` for a module whose work failed.
 */
export async function untilSettled(modules: readonly ModuleDefinition[], instances: ReadonlyMap<ModuleDefinition, unknown>, logger: Logger): Promise<void> {
  for (const mod of modules) {
    if (mod.settled === undefined) continue;
    const notice = setTimeout(() => logWarn(logger, `local start: ${mod.name} still works on the stored data, and the start is ready only once that is done`, { module: mod.name }), NOTICE_MS);
    try {
      await mod.settled(instances.get(mod));
    } catch (cause) {
      throw new KestrelBootError(mod.name, `its work on the stored data failed, so this copy does not hold the result: ${thrownMessage(cause)}`, "settle-failed", { cause });
    } finally {
      clearTimeout(notice);
    }
  }
}
