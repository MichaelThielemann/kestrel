import { existsSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  boot,
  loadConfig,
  loadModules,
  loadPipelines,
  silentLogger,
  type ModuleDefinition,
  type StepDescription,
} from "../packages/core/src/index.ts";
import { stepPrefix } from "../packages/core/src/defineModule.ts";
import { PLACEHOLDER_ARG, StepRegistry, type RegisteredStep } from "../packages/core/src/registry.ts";
import { withDataIn } from "./exampleData.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface ShippedSteps {
  modules: ModuleDefinition[];
  steps: RegisteredStep[];
}

function isModule(value: unknown): value is ModuleDefinition {
  return typeof value === "object" && value !== null && "name" in value && typeof value.name === "string";
}

/** The module of every package below `packages/` that has one, in the order of their directories. */
export async function packageModules(): Promise<ModuleDefinition[]> {
  const modules: ModuleDefinition[] = [];
  for (const dir of readdirSync(join(root, "packages")).sort()) {
    const file = join(root, "packages", dir, "module.ts");
    if (!existsSync(file)) continue;
    const namespace: unknown = await import(pathToFileURL(file).href);
    const loaded: unknown =
      typeof namespace === "object" && namespace !== null && "default" in namespace ? namespace.default : undefined;
    if (isModule(loaded)) modules.push(loaded);
  }
  return modules;
}

/** The steps of a module nobody configured, as far as it describes them without an instance; none when it cannot. */
export function standaloneSteps(mod: ModuleDefinition): RegisteredStep[] {
  if (mod.steps === undefined) return [];
  const registry = new StepRegistry();
  try {
    registry.register(mod.name, stepPrefix(mod.name), mod.steps(undefined), mod.describe?.(undefined) ?? {});
  } catch {
    return [];
  }
  return registry.list();
}

export function descriptionOf(step: RegisteredStep): StepDescription {
  return typeof step.describe === "function" ? step.describe(PLACEHOLDER_ARG) : step.describe;
}

export const stepKey = (step: RegisteredStep): string => `${step.owner} ${step.name}`;

/** The steps of the booted minimal example, and of every package module that registers them without an instance. */
export async function shippedSteps(): Promise<ShippedSteps> {
  const example = join(root, "examples", "minimal");
  const data = tempDir("kestrel-shipped-steps-");
  try {
    const config = await loadConfig(join(example, "kestrel.config.ts"));
    const kestrel = await boot({
      config: { ...withDataIn(config, data), http: null },
      modules: await loadModules(example, config),
      pipelines: await loadPipelines(example, config.pipelinesDir ?? "./pipelines"),
      logger: silentLogger,
      root: example,
    });
    const steps = new Map(kestrel.steps.list().map((step): [string, RegisteredStep] => [stepKey(step), step]));
    await kestrel.stop();
    const modules = (await packageModules()).filter((mod) => mod.steps !== undefined);
    for (const mod of modules)
      for (const step of standaloneSteps(mod)) if (!steps.has(stepKey(step))) steps.set(stepKey(step), step);
    return { modules, steps: [...steps.values()] };
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
}
