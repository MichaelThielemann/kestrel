import { createRequire } from "node:module";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { BootInput, KestrelConfigInput, ModuleDefinition, PipelineDefinition } from "@michaelthielemann/kestrel";
import * as engineLoad from "@michaelthielemann/kestrel/load";
import { describeUnsetEnv, startEnvRecording, type UnsetEnvRead } from "./envReads.ts";
import type { LoadIssue, LoadResult, PipelineFile } from "./plugin.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import type { Finding } from "./report.ts";

export type { LoadIssue, LoadResult } from "./plugin.ts";
export {
  describeUnsetEnv,
  mergeUnsetEnv,
  startEnvRecording,
  type EnvRecording,
  type UnsetEnvRead,
} from "./envReads.ts";

function resolveModuleFile(root: string, use: string): string {
  if (use.startsWith("./") || use.startsWith("../") || isAbsolute(use)) return resolve(root, use);
  return createRequire(pathToFileURL(resolve(root, "package.json")).href).resolve(use);
}

/** The loader functions `loadBackendProject` runs, in the shape `@michaelthielemann/kestrel/load` exports them. */
export type ProjectLoaders = Pick<
  typeof engineLoad,
  "loadConfig" | "loadModule" | "loadPipelineFile" | "pipelineFiles"
>;

/**
 * Loads a backend project's config, modules and pipelines file by file, from the given root; one
 * bad file becomes an issue and loading keeps going. `load` is the loader to run, by default this
 * package's own copy of `@michaelthielemann/kestrel/load`; a caller that boots with the project's
 * own core passes that core's `./load`.
 */
export async function loadBackendProject(
  root: string,
  entry?: string,
  load: ProjectLoaders = engineLoad,
): Promise<LoadResult> {
  const recording = startEnvRecording(root);
  try {
    const result = await loadBackendProjectFiles(root, entry, load);
    const unsetEnv = recording.stop();
    return unsetEnv.length === 0 ? result : { ...result, unsetEnv };
  } finally {
    recording.stop();
  }
}

async function loadBackendProjectFiles(
  root: string,
  entry: string | undefined,
  load: ProjectLoaders,
): Promise<LoadResult> {
  const { loadConfig, loadModule, loadPipelineFile, pipelineFiles } = load;
  const configFile = entry ?? join(root, "kestrel.config.ts");
  let config: KestrelConfigInput;
  try {
    config = await loadConfig(configFile);
  } catch (err) {
    return { issues: [{ file: configFile, message: err instanceof Error ? err.message : String(err) }] };
  }

  const modules: Record<string, ModuleDefinition> = {};
  const moduleFiles = new Map<string, string>();
  const issues: LoadIssue[] = [];
  for (const moduleEntry of config.modules) {
    try {
      const mod = await loadModule(root, moduleEntry);
      modules[moduleEntry.use] = mod;
      moduleFiles.set(mod.name, resolveModuleFile(root, moduleEntry.use));
    } catch (err) {
      issues.push({ use: moduleEntry.use, message: err instanceof Error ? err.message : String(err) });
    }
  }

  const files = await pipelineFiles(root, config.pipelinesDir ?? "./pipelines");
  const pipelines: PipelineDefinition[] = [];
  const pipelineFileList: PipelineFile[] = [];
  for (const file of files) {
    try {
      const def = await loadPipelineFile(file);
      pipelines.push(def);
      pipelineFileList.push({ file, pipelines: [def.name] });
    } catch (err) {
      issues.push({ file, message: err instanceof Error ? err.message : String(err) });
    }
  }

  const input: BootInput = { config, modules, pipelines, root };
  return { project: { input, kind: "backend", configFile, moduleFiles, pipelineFiles: pipelineFileList }, issues };
}

export function loadIssuesAsFindings(issues: readonly LoadIssue[]): Finding[] {
  return issues.map((issue) => ({
    id: `load/${issue.file ?? issue.use ?? issue.message}`,
    rule: "load/failed",
    severity: "error",
    tier: "source",
    where: issue.file !== undefined ? { file: issue.file } : issue.use !== undefined ? { module: issue.use } : {},
    message: issue.message,
    suggestion: "fix the file so it loads, then run check again",
    fix: { kind: "manual" },
    docs: upgradingDocs("load"),
  }));
}

/** The warning for environment variables the project's files read while loading and that had no value, or `undefined` when there were none. */
export function unsetEnvFinding(reads: readonly UnsetEnvRead[]): Finding | undefined {
  if (reads.length === 0) return undefined;
  return {
    id: "config/unset-env",
    rule: "config/unset-env",
    severity: "warning",
    tier: "load",
    where: {},
    message: describeUnsetEnv(reads),
    suggestion: "run check again with these variables set the way the real environment sets them",
    fix: { kind: "none" },
    docs: upgradingDocs("config-unset-env"),
  };
}
