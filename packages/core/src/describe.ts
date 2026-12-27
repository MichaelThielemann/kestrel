import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { BootWarning, Triggers } from "./boot.ts";
import { boundaryCast } from "./cast.ts";
import type { JsonSchema, ModuleDefinition, StepDescription } from "./defineModule.ts";
import { PLACEHOLDER_ARG, type StepRegistry } from "./registry.ts";
import type { ResolvedPipeline } from "./runner.ts";
import { VERSION } from "./version.ts";
import { describeConfig, type ConfigDefaults, type ConfigVariable } from "./zodSchema.ts";

export type { ConfigDefaults, ConfigStatus, ConfigVariable } from "./zodSchema.ts";
export { SECRET } from "./zodSchema.ts";
export { PLACEHOLDER_ARG } from "./registry.ts";

export interface ModuleManifest {
  name: string;
  use: string;
  version: string | null;
  provides: string[];
  requires: string[];
  optional: string[];
  config: { schema: JsonSchema; variables: ConfigVariable[] };
  steps: string[];
  eventHook: boolean;
  atomicScope: boolean;
  /** The events the module raises on its own: its static `emits` plus the names its `emitsFromConfig` computed from the parsed config. */
  emits: string[];
}

export interface StepManifest {
  name: string;
  module: string;
  factory: boolean;
  description: StepDescription;
}

export interface PipelineStepManifest {
  spec: string;
  name: string;
  module: string;
  description: StepDescription;
  /** The 1-based ordinal of the atomic group this step belongs to; absent outside a group. */
  atomic?: number;
}

export interface PipelineManifest {
  name: string;
  steps: PipelineStepManifest[];
}

export interface TriggersManifest {
  http: { method: string; path: string; pipeline: string }[];
  events: { event: string; pipeline: string }[];
  /** `timezone` is `cron.timezone` of the config; absent without it, and the expression is read in the zone of the process. */
  crons: { expression: string; pipeline: string; timezone?: string }[];
}

export interface Manifest {
  core: { version: string };
  contracts: string[];
  modules: ModuleManifest[];
  steps: StepManifest[];
  pipelines: PipelineManifest[];
  triggers: TriggersManifest;
  /**
   * The non-fatal conditions boot found, the same entries as `kestrel.warnings`. A reader must handle a
   * `code` it does not recognize.
   */
  warnings: BootWarning[];
}

export interface ManifestInput {
  root: string;
  modules: readonly ModuleDefinition[];
  uses: readonly string[];
  rawConfigs: ReadonlyMap<ModuleDefinition, unknown>;
  /** The same configs after their schema parsed them; absent outside a boot, where only the raw entries and the declared defaults are known. */
  parsedConfigs?: ReadonlyMap<ModuleDefinition, unknown>;
  /** The event names each module's `emitsFromConfig` computed from its parsed config; absent outside a boot, where only the static `emits` are known. */
  computedEmits?: ReadonlyMap<ModuleDefinition, readonly string[]>;
  /** The host-supplied defaults of each module entry that declares them; their paths report `source`. */
  configDefaults?: ReadonlyMap<ModuleDefinition, ConfigDefaults>;
  contracts: readonly string[];
  steps: StepRegistry;
  pipelines: ReadonlyMap<string, ResolvedPipeline>;
  triggers: Triggers;
  /** `cron.timezone` of the config. */
  timeZone?: string | undefined;
  /** The warnings of the boot that builds this manifest; absent outside a boot, where the manifest carries `[]`. */
  warnings?: readonly BootWarning[];
}

export function coreVersion(): string {
  return VERSION;
}

function packageNameOf(use: string): string {
  const parts = use.split("/");
  return use.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? use);
}

/** Version of the package a `use` entry names, found by walking up from the resolved module file to the package.json carrying that name; null for path entries and anything unresolvable. */
export function packageVersion(root: string, use: string): string | null {
  if (use.startsWith("./") || use.startsWith("../") || isAbsolute(use)) return null;
  const name = packageNameOf(use);
  let file: string;
  try {
    file = createRequire(pathToFileURL(resolve(root, "package.json")).href).resolve(use);
  } catch {
    return null;
  }
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) {
      try {
        const pkg = boundaryCast<{ name?: unknown; version?: unknown }>(
          JSON.parse(readFileSync(candidate, "utf8")),
          "json",
        );
        if (pkg.name === name) return typeof pkg.version === "string" ? pkg.version : null;
      } catch {
        return null;
      }
    }
    if (dirname(dir) === dir) return null;
  }
}

function stepName(spec: string): string {
  const colon = spec.indexOf(":");
  return colon === -1 ? spec : spec.slice(0, colon);
}

export function buildManifest(input: ManifestInput): Manifest {
  const zone = input.timeZone === undefined ? {} : { timezone: input.timeZone };
  const registered = input.steps.list();
  const modules = input.modules.map((mod, i): ModuleManifest => {
    const use = input.uses[i] ?? "";
    return {
      name: mod.name,
      use,
      version: packageVersion(input.root, use),
      provides: mod.provides.map((c) => c.name),
      requires: mod.requires.map((c) => c.name),
      optional: (mod.optional ?? []).map((c) => c.name),
      config: describeConfig(
        mod.configSchema,
        input.rawConfigs.get(mod),
        input.parsedConfigs?.get(mod),
        input.configDefaults?.get(mod),
      ),
      steps: registered.filter((s) => s.owner === mod.name).map((s) => s.name),
      eventHook: mod.triggers?.event !== undefined,
      atomicScope: mod.atomicScope !== undefined,
      emits: [...new Set([...(mod.emits ?? []), ...(input.computedEmits?.get(mod) ?? [])])],
    };
  });
  const steps = registered.map((s): StepManifest => ({
    name: s.name,
    module: s.owner,
    factory: s.factory,
    description: typeof s.describe === "function" ? s.describe(PLACEHOLDER_ARG) : s.describe,
  }));
  const pipelines = [...input.pipelines.values()].map((p): PipelineManifest => ({
    name: p.name,
    steps: p.steps.map((s) => ({
      spec: s.name,
      name: stepName(s.name),
      module: input.steps.owner(stepName(s.name)) ?? "",
      description: s.description,
      ...(s.atomic === undefined ? {} : { atomic: s.atomic }),
    })),
  }));
  return {
    core: { version: coreVersion() },
    contracts: [...input.contracts],
    modules,
    steps,
    pipelines,
    triggers: {
      http: input.triggers.http.map((r) => ({
        method: r.method,
        path: `/${r.segments.join("/")}`,
        pipeline: r.pipeline,
      })),
      events: input.triggers.events.map((e) => ({ event: e.event, pipeline: e.pipeline })),
      crons: input.triggers.crons.map((c) => ({ expression: c.expression, pipeline: c.pipeline, ...zone })),
    },
    warnings: [...(input.warnings ?? [])],
  };
}
