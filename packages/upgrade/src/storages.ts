import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { effectiveModuleConfig, pipelineSteps, type PipelineDefinition } from "@michaelthielemann/kestrel";
import { loadConfig, loadModule, loadPipelineFile, pipelineFiles } from "@michaelthielemann/kestrel/load";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { ConditionSources } from "@michaelthielemann/kestrel-contracts/helpers/empty-text-conditions";
import type { ModuleStorage } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { isRecord } from "./guards.ts";
import { importInstalled } from "./installed.ts";
import type { UpgradePlugin } from "./plugin.ts";
import { detectPlugin } from "./pluginRules.ts";
import { createScratchCopy, removeScratchCopy } from "./scratch.ts";
import { projectSvgSanitizer, type ConfiguredModule, type ProjectSvgSanitizer } from "./svgSanitizer.ts";
import { useToken } from "./useToken.ts";

/** A module package with storage migrations, and the collections whose presence shows that a database holds its data. */
export interface StoragePackage {
  package: string;
  collections: readonly string[];
}

/** The module packages whose `./storage` export the `data` and `migrate` commands run, in the order a module depends on another. */
export const STORAGE_PACKAGES: readonly StoragePackage[] = [
  { package: "@michaelthielemann/kestrel-media-default", collections: ["media_items"] },
  { package: "@michaelthielemann/kestrel-images-default", collections: ["images_variants", "images_retired"] },
  { package: "@michaelthielemann/kestrel-authn-multi", collections: ["authn_users"] },
];

/** A package whose collections the database holds but whose `./storage` export could not be loaded from the project. */
export interface UnresolvedStorage {
  package: string;
  collections: string[];
}

/**
 * What {@link projectStorages} found. `configFrom` names where the module configs came from;
 * `configProblem` is set when the module configs could be loaded neither from `kestrel.config.ts` nor
 * through the project's host plugin although at least one of the two is there, so the storages were
 * built with the defaults; `configMissing` is set when there is no `kestrel.config.ts` and no host plugin
 * loads the project, so the storages were built with the defaults and the project's module entries are
 * unknown. `mediaPrefix` is the key prefix the
 * media storage converts to, when the database holds media. `svgSanitizer` is set when
 * {@link ProjectStoragesOptions.sanitizeSvg} asked for it and the database holds media; the media
 * storage then cleans the 5.x SVGs with it when it has no `broken`.
 */
export interface ProjectStorages {
  storages: ModuleStorage[];
  unresolved: UnresolvedStorage[];
  configFrom: string;
  configProblem?: string;
  configMissing?: true;
  mediaPrefix?: string;
  svgSanitizer?: Omit<ProjectSvgSanitizer, "sanitize">;
}

/** The inputs of {@link projectStorages} besides the project and the database. */
export interface ProjectStoragesOptions {
  /** The host plugins to load the module configs through when `kestrel.config.ts` does not load by itself. */
  plugins?: readonly UpgradePlugin[];
  /** Module configs {@link loadModuleConfigs} already loaded; `plugins` is not consulted when these are given. */
  moduleConfigs?: ModuleConfigs;
  /** A media key prefix that replaces the one of `media-default`'s config. */
  mediaPrefix?: string;
  /** Gives the media storage the project's `sanitize.svg` step, set up offline, to clean the 5.x SVGs with. */
  sanitizeSvg?: boolean;
}

const MEDIA_PACKAGE = "@michaelthielemann/kestrel-media-default";

function tablesOf(file: string): Set<string> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = boundaryCast<Array<{ name: string }>>(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all(), "host");
    return new Set(rows.map((r) => r.name));
  } finally {
    db.close();
  }
}

/**
 * The project's module configs as {@link loadModuleConfigs} found them. `configs` holds the effective
 * config of the first entry per module token, with a path the host plugin resolved inside its scratch
 * copy of the project pointing at the same place in the project; `from` names where they came from; `problem` is set when
 * neither `kestrel.config.ts` nor the host plugin loaded although at least one of the two is there;
 * `missing` is set when there is no `kestrel.config.ts` and no host plugin; `bodyLimits` holds the request body
 * limits the loaded config sets under `http` (empty when it sets none) and is absent when no config loaded; `steps` are
 * the steps of the pipelines that loaded.
 */
export interface ModuleConfigs {
  configs: Map<string, unknown>;
  modules: ConfiguredModule[];
  steps?: ConditionSources["steps"];
  from: string;
  bodyLimits?: BodyLimits;
  problem?: string;
  missing?: true;
}

/** The `http.maxBodyBytes` and `http.maxJsonBodyBytes` a project's config sets; a limit it leaves out is `undefined`. */
export interface BodyLimits {
  maxBodyBytes?: number | undefined;
  maxJsonBodyBytes?: number | undefined;
}

function bodyLimitsOf(http: unknown): BodyLimits {
  if (!isRecord(http)) return {};
  return { maxBodyBytes: typeof http.maxBodyBytes === "number" ? http.maxBodyBytes : undefined, maxJsonBodyBytes: typeof http.maxJsonBodyBytes === "number" ? http.maxJsonBodyBytes : undefined };
}

function messageOf(thrown: unknown): string {
  return thrown instanceof Error ? thrown.message : String(thrown);
}

type ModuleEntry = Parameters<typeof effectiveModuleConfig>[0] & { use: string };

type Rebase = (value: unknown) => unknown;

const unchanged: Rebase = (value) => value;

function setupConfig(entry: ModuleEntry, rebase: Rebase = unchanged): unknown {
  return rebase(effectiveModuleConfig({ config: entry.config ?? {}, defaults: entry.defaults }));
}

function byToken(modules: readonly ModuleEntry[], rebase: Rebase = unchanged): Map<string, unknown> {
  const configs = new Map<string, unknown>();
  for (const entry of modules) if (!configs.has(useToken(entry.use))) configs.set(useToken(entry.use), setupConfig(entry, rebase));
  return configs;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

async function scratchRebase(scratch: string, root: string): Promise<Rebase> {
  const real = await realpath(scratch).catch(() => scratch);
  const prefixes = real === scratch ? [scratch] : [scratch, real];
  const rebase: Rebase = (value) => {
    if (typeof value === "string") {
      for (const prefix of prefixes) {
        if (value === prefix) return root;
        if (value.startsWith(`${prefix}${sep}`)) return join(root, value.slice(prefix.length + 1));
      }
      return value;
    }
    if (Array.isArray(value)) return value.map(rebase);
    if (isPlainRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, rebase(inner)]));
    return value;
  };
  return rebase;
}

function stepsOf(pipelines: readonly PipelineDefinition[]): ConditionSources["steps"] {
  return pipelines.flatMap(({ name, steps }) => pipelineSteps(steps).map((spec) => ({ pipeline: name, spec })));
}

async function stepsIn(root: string, dir: string): Promise<ConditionSources["steps"]> {
  const loaded = await Promise.allSettled((await pipelineFiles(root, dir)).map(loadPipelineFile));
  return stepsOf(loaded.flatMap((one) => (one.status === "fulfilled" ? [one.value] : [])));
}

async function pluginConfigs(root: string, plugin: UpgradePlugin): Promise<ModuleConfigs | string> {
  const scratch = await createScratchCopy(root);
  try {
    const loaded = await plugin.load(root, scratch.dir, new Map());
    if (loaded.project === undefined) return `the "${plugin.kind}" plugin could not load the project${loaded.issues.length === 0 ? "" : `: ${loaded.issues.map((i) => i.message).join("; ")}`}`;
    const definitions = loaded.project.input.modules;
    const rebase = await scratchRebase(scratch.dir, root);
    const modules = loaded.project.input.config.modules.map((entry): ConfiguredModule => ({
      use: entry.use,
      config: setupConfig(entry, rebase),
      definition: async () => {
        const definition = Object.hasOwn(definitions, entry.use) ? definitions[entry.use] : undefined;
        if (definition === undefined) throw new Error(`the "${plugin.kind}" plugin loaded no module for ${entry.use}`);
        return definition;
      },
    }));
    return { configs: byToken(loaded.project.input.config.modules, rebase), modules, steps: stepsOf(loaded.project.input.pipelines), from: `the "${plugin.kind}" plugin`, bodyLimits: bodyLimitsOf(loaded.project.input.config.http) };
  } catch (thrown) {
    return `the "${plugin.kind}" plugin's load() threw: ${messageOf(thrown)}`;
  } finally {
    await removeScratchCopy(scratch);
  }
}

/**
 * Loads the module configs of the project at `root` from `kestrel.config.ts`, and through `plugin`, the
 * project's detected host plugin, when that file does not load by itself or is absent.
 */
export async function loadModuleConfigs(root: string, plugin: UpgradePlugin | undefined): Promise<ModuleConfigs> {
  const file = join(root, "kestrel.config.ts");
  const problems: string[] = [];
  if (existsSync(file)) {
    try {
      const config = await loadConfig(file);
      const modules = config.modules.map((entry): ConfiguredModule => ({ use: entry.use, config: setupConfig(entry), definition: () => loadModule(root, entry) }));
      return { configs: byToken(config.modules), modules, steps: await stepsIn(root, config.pipelinesDir ?? "./pipelines"), from: "kestrel.config.ts", bodyLimits: bodyLimitsOf(config.http) };
    } catch (thrown) {
      problems.push(`kestrel.config.ts could not be loaded: ${messageOf(thrown)}`);
    }
  }
  if (plugin !== undefined) {
    const fromPlugin = await pluginConfigs(root, plugin);
    if (typeof fromPlugin !== "string") return fromPlugin;
    problems.push(fromPlugin);
  }
  return problems.length === 0 ? { configs: new Map(), modules: [], from: "the defaults, without a kestrel.config.ts", missing: true } : { configs: new Map(), modules: [], from: "the defaults", problem: problems.join("; ") };
}

function storageFactory(mod: unknown): ((config: unknown, deps?: unknown) => ModuleStorage) | undefined {
  if (!isRecord(mod) || typeof mod.storage !== "function") return undefined;
  return boundaryCast<(config: unknown, deps?: unknown) => ModuleStorage>(mod.storage, "host");
}

/**
 * The storages of the modules whose collections `dbFile` holds, built from the `./storage` export of
 * each module package as the project has it installed, with the module's config from
 * `<root>/kestrel.config.ts`, from the project's host plugin when that file does not load by itself,
 * and the defaults when there is neither. A module whose collections are absent has no data to
 * convert and is left out; one whose `./storage` export cannot be loaded is listed under `unresolved`.
 */
export async function projectStorages(root: string, dbFile: string, options: ProjectStoragesOptions = {}): Promise<ProjectStorages> {
  const tables = tablesOf(dbFile);
  const { configs, modules, from, problem, missing } = options.moduleConfigs ?? (await loadModuleConfigs(root, (await detectPlugin(options.plugins ?? [], root)).plugin));
  const storages: ModuleStorage[] = [];
  const unresolved: UnresolvedStorage[] = [];
  let mediaPrefix: string | undefined;
  let svgSanitizer: ProjectStorages["svgSanitizer"];
  for (const candidate of STORAGE_PACKAGES) {
    const present = candidate.collections.filter((c) => tables.has(c));
    if (present.length === 0) continue;
    const factory = storageFactory(await importInstalled(root, `${candidate.package}/storage`));
    if (factory === undefined) {
      unresolved.push({ package: candidate.package, collections: present });
      continue;
    }
    const loaded = configs.get(useToken(candidate.package));
    const config: Record<string, unknown> = isRecord(loaded) ? { ...loaded } : {};
    if (candidate.package === MEDIA_PACKAGE) {
      if (options.mediaPrefix !== undefined) config.prefix = options.mediaPrefix;
      mediaPrefix = typeof config.prefix === "string" ? config.prefix : "media/";
      if (options.sanitizeSvg === true) {
        const { sanitize, ...found } = await projectSvgSanitizer(root, modules);
        svgSanitizer = found;
        storages.push(factory(config, sanitize === undefined ? {} : { sanitizeSvg: sanitize }));
        continue;
      }
    }
    storages.push(factory(config));
  }
  return { storages, unresolved, configFrom: options.mediaPrefix === undefined ? from : "--media-prefix", ...(problem === undefined ? {} : { configProblem: problem }), ...(missing === undefined ? {} : { configMissing: missing }), ...(mediaPrefix === undefined ? {} : { mediaPrefix }), ...(svgSanitizer === undefined ? {} : { svgSanitizer }) };
}
