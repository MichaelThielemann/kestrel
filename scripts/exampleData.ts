import { join } from "node:path";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function relocated(value: unknown, dir: string): unknown {
  if (typeof value === "string" && value.startsWith("./data/")) return join(dir, value.slice("./data/".length));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, relocated(child, dir)]));
  return value;
}

/** The example's module config with every path under `./data/` moved under `dir`, so a test that boots the example does not take the instance lock of the database other test files boot on. */
export function withDataIn<M extends { config?: unknown }, C extends { modules: readonly M[] }>(config: C, dir: string): C {
  return { ...config, modules: config.modules.map((module) => ({ ...module, config: relocated(module.config, dir) })) };
}
