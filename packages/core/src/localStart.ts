import type { ModuleDefinition } from "./defineModule.ts";
import { thrownMessage } from "./errorData.ts";
import { KestrelBootError } from "./errors.ts";
import { logWarn, type Logger } from "./logger.ts";
import type { Sink } from "./sink.ts";

/** The environment variable a tool sets for a start of the release on a copy of the data, which a host reads with {@link localStartRequested} and hands to `boot()` as `localStart`. */
export const LOCAL_START_ENV = "KESTREL_LOCAL_START";

const NOTICE_MS = 5000;

/** Whether `env` asks for a local start: the variable {@link LOCAL_START_ENV} is `1`. */
export function localStartRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[LOCAL_START_ENV] === "1";
}

/** The tables one module names to a tool that starts the release on a copy of the data. */
export interface NamedTables {
  module: string;
  /** Its tables that hold only instance state (`instanceState`). */
  instanceState: readonly string[];
  /** The tables its work on the stored data writes, as `settled` answers them. Empty after a start that is no local one, which does not wait for that work. */
  settled: readonly string[];
}

/** What a tool that starts the release on a copy of the data reads of the booted instance; see `writeBootReport`. */
export interface StartFacts {
  /** Whether this is a local start: `boot()` got `localStart: true`. */
  localStart: boolean;
  /** The tables each module names, in boot order and without the modules that name none. */
  namedTables: readonly NamedTables[];
  /** The names of the events a local start raised that no consumer gets, since the event module keeps them in memory only; empty after any other start. */
  undelivered: readonly string[];
}

const stateTables = (mod: ModuleDefinition): string[] => Object.keys(mod.instanceState ?? {});

/** Reports `table-named-twice` for a table that two of `modules` name as instance state. */
export function checkInstanceState(modules: readonly ModuleDefinition[], sink: Sink): void {
  const owners = new Map<string, string>();
  for (const mod of modules) {
    for (const table of stateTables(mod)) {
      const owner = owners.get(table);
      if (owner === undefined) owners.set(table, mod.name);
      else
        sink.fail(
          "table-named-twice",
          mod.name,
          `names the table "${table}" as instance state, and so does ${owner}; a table belongs to the one module that creates it. fix: take "${table}" out of instanceState of the module that does not create it`,
        );
    }
  }
}

async function settledTables(mod: ModuleDefinition, instance: unknown, logger: Logger): Promise<string[]> {
  if (mod.settled === undefined) return [];
  const notice = setTimeout(
    () =>
      logWarn(
        logger,
        `local start: ${mod.name} still works on the stored data, and the start is ready only once that is done`,
        { module: mod.name },
      ),
    NOTICE_MS,
  );
  try {
    return [...new Set(await mod.settled(instance))];
  } catch (cause) {
    throw new KestrelBootError(
      mod.name,
      `its work on the stored data failed, so this copy does not hold the result: ${thrownMessage(cause)}`,
      "settle-failed",
      { cause },
    );
  } finally {
    clearTimeout(notice);
  }
}

/**
 * The {@link StartFacts} of the booted `modules`. A local start first waits until the work of each module beside the
 * running server is done (`settled`), one module after another. It sets no limit, since only the tool that asked for the
 * local start knows how long that may take; a module it still waits for after a few seconds is named in a warning. Throws
 * the boot error `settle-failed` for a module whose work failed, and `table-named-twice` for a table that is named as the
 * result of that work and by another module or as instance state as well.
 */
export async function startFacts(
  localStart: boolean,
  modules: readonly ModuleDefinition[],
  instances: ReadonlyMap<ModuleDefinition, unknown>,
  logger: Logger,
): Promise<StartFacts> {
  const claims = new Map(
    modules.flatMap((mod) =>
      stateTables(mod).map((table): [string, string] => [table, `${mod.name} names it as instance state`]),
    ),
  );
  const namedTables: NamedTables[] = [];
  for (const mod of modules) {
    const settled = localStart ? await settledTables(mod, instances.get(mod), logger) : [];
    for (const table of settled) {
      const claim = claims.get(table);
      if (claim !== undefined)
        throw new KestrelBootError(
          mod.name,
          `names the table "${table}" as changed by its work on the stored data, but ${claim}, so it is not clear whether an update brings its rows along. fix: let settled name only tables the module creates itself, and none of its instanceState`,
          "table-named-twice",
        );
      claims.set(table, `${mod.name} names it as changed by its work`);
    }
    const instanceState = stateTables(mod);
    if (instanceState.length + settled.length > 0) namedTables.push({ module: mod.name, instanceState, settled });
  }
  const undelivered = localStart
    ? new Set(modules.flatMap((mod) => mod.triggers?.undelivered?.(instances.get(mod)) ?? []))
    : [];
  return { localStart, namedTables, undelivered: [...undelivered] };
}
