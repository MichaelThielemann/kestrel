import { effectiveModuleConfig } from "@michaelthielemann/kestrel";
import { useToken } from "./useToken.ts";

/** An entry of `modules` in a loaded project config. */
export type ModuleEntry = Parameters<typeof effectiveModuleConfig>[0] & { use: string };

/** Rewrites the paths inside a config, such as from a scratch copy to the project. */
export type Rebase = (value: unknown) => unknown;

const unchanged: Rebase = (value) => value;

/** The config an entry starts with: its own over the defaults its host gives it. */
export function setupConfig(entry: ModuleEntry, rebase: Rebase = unchanged): unknown {
  return rebase(effectiveModuleConfig({ config: entry.config ?? {}, defaults: entry.defaults }));
}

/** The config of the first entry per module token, see {@link useToken}. */
export function byToken(modules: readonly ModuleEntry[], rebase: Rebase = unchanged): Map<string, unknown> {
  const configs = new Map<string, unknown>();
  for (const entry of modules)
    if (!configs.has(useToken(entry.use))) configs.set(useToken(entry.use), setupConfig(entry, rebase));
  return configs;
}
