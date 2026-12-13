import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { boot, loadConfig, loadModules, loadPipelines, silentLogger, type ModuleDefinition, type StepDescription } from "../packages/core/src/index.ts";
import { stepPrefix } from "../packages/core/src/defineModule.ts";
import { PLACEHOLDER_ARG, StepRegistry, type RegisteredStep } from "../packages/core/src/registry.ts";
import { withDataIn } from "./exampleData.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const example = join(root, "examples", "minimal");
const data = mkdtempSync(join(tmpdir(), "kestrel-step-effects-"));
afterAll(() => rmSync(data, { recursive: true, force: true }));

function isModule(value: unknown): value is ModuleDefinition {
  return typeof value === "object" && value !== null && "name" in value && typeof value.name === "string";
}

async function packageModules(): Promise<ModuleDefinition[]> {
  const modules: ModuleDefinition[] = [];
  for (const dir of readdirSync(join(root, "packages")).sort()) {
    const file = join(root, "packages", dir, "module.ts");
    if (!existsSync(file)) continue;
    const namespace: unknown = await import(pathToFileURL(file).href);
    const loaded: unknown = typeof namespace === "object" && namespace !== null && "default" in namespace ? namespace.default : undefined;
    if (isModule(loaded) && loaded.steps !== undefined) modules.push(loaded);
  }
  return modules;
}

function standaloneSteps(mod: ModuleDefinition): RegisteredStep[] {
  if (mod.steps === undefined) return [];
  const registry = new StepRegistry();
  try {
    registry.register(mod.name, stepPrefix(mod.name), mod.steps(undefined), mod.describe?.(undefined) ?? {});
  } catch {
    return [];
  }
  return registry.list();
}

function descriptionOf(step: RegisteredStep): StepDescription {
  return typeof step.describe === "function" ? step.describe(PLACEHOLDER_ARG) : step.describe;
}

describe("step effects", { timeout: 60_000 }, () => {
  it("every step of every package declares its effect", async () => {
    const config = await loadConfig(join(example, "kestrel.config.ts"));
    const kestrel = await boot({ config: { ...withDataIn(config, data), http: null }, modules: await loadModules(example, config), pipelines: await loadPipelines(example, config.pipelinesDir ?? "./pipelines"), logger: silentLogger, root: example });
    const key = (step: RegisteredStep): string => `${step.owner} ${step.name}`;
    const steps = new Map(kestrel.steps.list().map((step): [string, RegisteredStep] => [key(step), step]));
    await kestrel.stop();
    const modules = await packageModules();
    for (const mod of modules) for (const step of standaloneSteps(mod)) if (!steps.has(key(step))) steps.set(key(step), step);

    const unreached = modules.filter((mod) => ![...steps.values()].some((step) => step.owner === mod.name)).map((mod) => mod.name);
    expect(unreached).toEqual([]);
    const undeclared = [...steps.values()].filter((step) => descriptionOf(step).effect === undefined).map(key);
    expect(undeclared).toEqual([]);
  });
});
