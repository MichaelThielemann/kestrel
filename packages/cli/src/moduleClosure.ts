import type { ModuleDefinition } from "@michaelthielemann/kestrel";

/** A module of the project under the `use` of its config entry. */
export interface ListedModule {
  readonly use: string;
  readonly module: ModuleDefinition;
}

/** The `use` of every module that provides the user module's contract, and of every module those need, in config order. */
export function moduleClosure(listed: readonly ListedModule[], contract: string): string[] {
  const wanted = new Set<string>();
  const visit = (name: string): void => {
    for (const { use, module } of listed) {
      if (wanted.has(use) || !module.provides.some((c) => c.name === name)) continue;
      wanted.add(use);
      for (const required of module.requires) visit(required.name);
    }
  };
  visit(contract);
  return listed.map((entry) => entry.use).filter((use) => wanted.has(use));
}
