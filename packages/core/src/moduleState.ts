import type { InstanceHealth, Introspection, ModuleDefinition } from "./defineModule.ts";
import { errorData, thrownName } from "./errorData.ts";
import type { Logger } from "./logger.ts";

export interface ModuleStateReader {
  /** The `health()` of every module that declares it, for {@link InstanceHealth.modules}. */
  health: () => InstanceHealth["modules"];
  usage: NonNullable<Introspection["usage"]>;
}

/** Reads the `health` and `usage` hooks of `modules`; the error of a hook that throws is logged once per module and hook. */
export function moduleStateReader(modules: readonly ModuleDefinition[], instances: ReadonlyMap<ModuleDefinition, unknown>, logger: Logger): ModuleStateReader {
  const logged = { health: new Set<ModuleDefinition>(), usage: new Set<ModuleDefinition>() };
  const threw = (hook: keyof typeof logged, mod: ModuleDefinition, error: unknown): void => {
    if (logged[hook].has(mod)) return;
    logged[hook].add(mod);
    logger.error(`${mod.name}: ${hook}() threw`, { module: mod.name, ...errorData(error) });
  };
  return {
    health: () =>
      modules.flatMap((mod) => {
        if (mod.health === undefined) return [];
        try {
          return [{ module: mod.name, ...(mod.health(instances.get(mod)) ?? { ok: true }) }];
        } catch (error) {
          threw("health", mod, error);
          return [{ module: mod.name, ok: false, reason: `health() threw ${thrownName(error)}; the server log has the error`, restartRequired: false }];
        }
      }),
    usage: () =>
      modules.flatMap((mod) => {
        try {
          const spent = mod.usage?.(instances.get(mod));
          return spent === undefined ? [] : [{ module: mod.name, ...spent }];
        } catch (error) {
          threw("usage", mod, error);
          return [];
        }
      }),
  };
}
