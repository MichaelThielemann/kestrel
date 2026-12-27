import type { InstanceHealth, Introspection, ModuleDefinition, ModuleUsage } from "./defineModule.ts";
import { errorData, thrownName } from "./errorData.ts";
import { isRecord } from "./guards.ts";
import type { Logger } from "./logger.ts";

const WAITS = ["count", "over10Ms", "timedOut", "totalMs", "maxMs"] as const satisfies ReadonlyArray<
  keyof ModuleUsage["waits"]
>;

function invalidCounter(usage: unknown): string | undefined {
  const isCounter = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value) && value >= 0;
  if (!isRecord(usage) || !isCounter(usage.busyMs)) return "busyMs";
  const waits = isRecord(usage.waits) ? usage.waits : {};
  const invalid = WAITS.find((name) => !isCounter(waits[name]));
  return invalid === undefined ? undefined : `waits.${invalid}`;
}

export interface ModuleStateReader {
  /** The `health()` of every module that declares it, for {@link InstanceHealth.modules}. */
  health: () => InstanceHealth["modules"];
  usage: NonNullable<Introspection["usage"]>;
}

/** Reads the `health` and `usage` hooks of `modules`; a hook that throws, and a `usage` hook that answers no counters, is logged once per module and hook. */
export function moduleStateReader(
  modules: readonly ModuleDefinition[],
  instances: ReadonlyMap<ModuleDefinition, unknown>,
  logger: Logger,
): ModuleStateReader {
  const logged = { health: new Set<ModuleDefinition>(), usage: new Set<ModuleDefinition>() };
  const logOnce = (
    hook: keyof typeof logged,
    mod: ModuleDefinition,
    what: string,
    data: Record<string, unknown>,
  ): void => {
    if (logged[hook].has(mod)) return;
    logged[hook].add(mod);
    logger.error(`${mod.name}: ${hook}() ${what}`, { module: mod.name, ...data });
  };
  return {
    health: () =>
      modules.flatMap((mod) => {
        if (mod.health === undefined) return [];
        try {
          return [{ module: mod.name, ...(mod.health(instances.get(mod)) ?? { ok: true }) }];
        } catch (error) {
          logOnce("health", mod, "threw", errorData(error));
          return [
            {
              module: mod.name,
              ok: false,
              reason: `health() threw ${thrownName(error)}; the server log has the error`,
              restartRequired: false,
            },
          ];
        }
      }),
    usage: () =>
      modules.flatMap((mod) => {
        if (mod.usage === undefined) return [];
        try {
          const spent = mod.usage(instances.get(mod));
          const invalid = invalidCounter(spent);
          if (invalid === undefined) return [{ module: mod.name, ...spent }];
          logOnce("usage", mod, `answered no valid ${invalid}`, {
            hint: `return busyMs and waits { ${WAITS.join(", ")} } from the hook, each a finite number of 0 or more`,
          });
        } catch (error) {
          logOnce("usage", mod, "threw", errorData(error));
        }
        return [];
      }),
  };
}
