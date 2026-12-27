import { existsSync, readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { resolve } from "node:path";
import type { BootCheck } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import {
  loadHostPlugins,
  PLUGIN_API_VERSION,
  refusalMessage,
  scanHosts,
  selectHostPlugin,
  type LoadableHost,
  type LoadedHost,
  type OutdatedHost,
} from "@michaelthielemann/kestrel-upgrade/hosts";
import type { HostProblem, LoadedProject, LoadIssue } from "@michaelthielemann/kestrel-upgrade/plugin";
import {
  loadBackendProject,
  mergeUnsetEnv,
  startEnvRecording,
  type UnsetEnvRead,
} from "@michaelthielemann/kestrel-upgrade/project";
import { mergeSandboxEntries, sandboxBootInput, type SandboxResult } from "@michaelthielemann/kestrel-upgrade/sandbox";
import { createScratchCopy, removeScratchCopy } from "@michaelthielemann/kestrel-upgrade/scratch";
import { undeclaredContentOf, undeclaredReadProblems } from "@michaelthielemann/kestrel-upgrade/undeclared";
import { copyDatabase, sandboxedDatabaseFile } from "./databaseCopy.ts";
import { mixedVersionProblems } from "./mixedVersions.ts";
import { importProjectCore, isProjectLoad, projectCoreUrl, type ProjectCore } from "./projectCore.ts";
import { cliVersion } from "./usage.ts";

export interface ProjectOptions {
  root: string;
  runSetup: readonly string[];
  noPlugins: boolean;
  /** A database file whose committed content the sandboxed `persistence-sqlite` of the project starts on, as a copy. */
  db?: string;
}

export interface PluginInfo {
  package: string;
  version: string;
  kind: string;
}

/** A project loaded into its scratch copy, with the process cwd set to that copy. */
export interface PreparedProject {
  root: string;
  scratchDir: string;
  core: ProjectCore;
  coreVersion: string;
  kind: string;
  installed: Record<string, string>;
  plugins: PluginInfo[];
  plugin?: LoadedHost;
  project?: LoadedProject;
  issues: LoadIssue[];
  /** The environment variables without a value that the project's files read while it loaded. */
  unsetEnv: UnsetEnvRead[];
  box?: SandboxResult;
}

export type PrepareFailure =
  | { ok: false; kind: "refused"; message: string }
  | { ok: false; kind: "outdated"; outdated: OutdatedHost[]; root: string; installed: Record<string, string> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** The installed version of every `@michaelthielemann/kestrel*` package the project's package.json names. */
export function installedKestrelVersions(root: string): Record<string, string> {
  const rootPkgFile = resolve(root, "package.json");
  const pkg = readJson(rootPkgFile);
  const installed: Record<string, string> = {};
  if (!isRecord(pkg)) return installed;
  for (const block of [pkg.dependencies, pkg.devDependencies]) {
    if (!isRecord(block)) continue;
    for (const name of Object.keys(block)) {
      if (!name.startsWith("@michaelthielemann/kestrel")) continue;
      try {
        const file = findPackageJSON(name, rootPkgFile);
        const dep = file === undefined ? undefined : readJson(file);
        if (isRecord(dep) && typeof dep.version === "string") installed[name] = dep.version;
      } catch {
        continue;
      }
    }
  }
  return installed;
}

/** Replaces the scratch directory in every string of `value` with the project root. */
export function remapPaths<T>(value: T, scratchDir: string, root: string): T {
  const walk = (item: unknown): unknown => {
    if (typeof item === "string") return item.split(scratchDir).join(root);
    if (Array.isArray(item)) return item.map(walk);
    if (isRecord(item)) return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, walk(entry)]));
    return item;
  };
  return boundaryCast<T>(walk(value), "json");
}

function scanProjectHosts(root: string): { ok: true; loadable: LoadableHost[] } | PrepareFailure {
  const scan = scanHosts(root, { cliVersion: cliVersion() });
  if (scan.refused.length > 0)
    return { ok: false, kind: "refused", message: scan.refused.map(refusalMessage).join("\n") };
  if (scan.outdated.length > 0)
    return { ok: false, kind: "outdated", outdated: scan.outdated, root, installed: installedKestrelVersions(root) };
  return { ok: true, loadable: scan.loadable };
}

async function choosePlugin(
  root: string,
  loadable: readonly LoadableHost[],
): Promise<{ ok: true; plugin?: LoadedHost } | PrepareFailure> {
  const { loaded, refused } = await loadHostPlugins(loadable, {
    pluginApiVersion: PLUGIN_API_VERSION,
    cliVersion: cliVersion(),
  });
  if (refused.length > 0) return { ok: false, kind: "refused", message: refused.map(refusalMessage).join("\n") };
  const selection = await selectHostPlugin(loaded, root);
  if (!selection.ok) return { ok: false, kind: "refused", message: selection.message };
  return selection.active === undefined ? { ok: true } : { ok: true, plugin: selection.active };
}

/**
 * Loads the project at `options.root` into a scratch copy that is the process cwd from before any
 * host plugin code runs until `body` returns, through the detecting host plugin or the built-in
 * backend loader with the project's own core, and sandboxes its boot input. An outdated or refused
 * host package fails it also with `noPlugins`. The cwd is restored and the copy removed afterwards.
 */
export async function withProject<T>(
  options: ProjectOptions,
  body: (prepared: PreparedProject) => Promise<T>,
): Promise<{ ok: true; value: T } | PrepareFailure> {
  const root = resolve(options.root);
  const resolved = await importProjectCore(root);
  if (!resolved.ok) return { ok: false, kind: "refused", message: resolved.message };
  const scanned = scanProjectHosts(root);
  if (!scanned.ok) return scanned;
  const scratch = await createScratchCopy(root);
  const previousCwd = process.cwd();
  process.chdir(scratch.dir);
  try {
    const chosen = options.noPlugins ? { ok: true as const } : await choosePlugin(root, scanned.loadable);
    if (!chosen.ok) return chosen;
    const plugin = "plugin" in chosen ? chosen.plugin : undefined;
    if (plugin === undefined && !existsSync(resolve(root, "kestrel.config.ts"))) {
      return {
        ok: false,
        kind: "refused",
        message: `${root} has no kestrel.config.ts, and no host package's plugin detects it`,
      };
    }
    const loadModule: unknown = plugin === undefined ? await import(projectCoreUrl(root, "/load")) : undefined;
    const issues: LoadIssue[] = [];
    let unsetEnv: UnsetEnvRead[] = [];
    let project: LoadedProject | undefined;
    const recording = startEnvRecording(scratch.dir);
    try {
      if (plugin !== undefined) {
        const result = await plugin.plugin.load(root, scratch.dir, new Map());
        project = result.project;
        issues.push(...result.issues);
        unsetEnv = mergeUnsetEnv(result.unsetEnv, recording.stop());
      } else {
        if (!isProjectLoad(loadModule)) throw new Error("the project core's ./load export is missing its loaders");
        const result = await loadBackendProject(scratch.dir, undefined, loadModule);
        project = result.project;
        issues.push(...result.issues);
        unsetEnv = mergeUnsetEnv(result.unsetEnv);
      }
    } catch (err) {
      issues.push({ message: err instanceof Error ? err.message : String(err) });
      unsetEnv = mergeUnsetEnv(unsetEnv, recording.stop());
    } finally {
      recording.stop();
    }
    let box: SandboxResult | undefined;
    if (project !== undefined) {
      const merged = plugin === undefined ? { issues: [] } : mergeSandboxEntries(plugin.plugin);
      issues.push(...merged.issues);
      const entries = "entries" in merged && merged.entries !== undefined ? { entries: merged.entries } : {};
      box = sandboxBootInput(project.input, { dir: scratch.dir, consent: options.runSetup, ...entries });
    }
    const prepared: PreparedProject = {
      root,
      scratchDir: scratch.dir,
      core: resolved.core,
      coreVersion: resolved.version,
      kind: project?.kind ?? (plugin === undefined ? "backend" : plugin.kind),
      installed: installedKestrelVersions(root),
      plugins: plugin === undefined ? [] : [{ package: plugin.package, version: plugin.version, kind: plugin.kind }],
      issues,
      unsetEnv,
      ...(plugin === undefined ? {} : { plugin }),
      ...(project === undefined ? {} : { project }),
      ...(box === undefined ? {} : { box }),
    };
    return { ok: true, value: await body(prepared) };
  } finally {
    process.chdir(previousCwd);
    await removeScratchCopy(scratch);
  }
}

/** What the stored content of `--db` holds that is worth knowing and no problem. */
export interface ContentNote {
  code: "undeclared-content";
  message: string;
  hint: string;
}

/** A project's boot check in the scratch copy, plus what its host plugin checks beyond `boot()`. */
export interface Inspection {
  prepared: PreparedProject;
  bootCheck?: BootCheck;
  host: HostProblem[];
  notes: ContentNote[];
  /** Why `options.db` cannot be used; the boot was not checked then. */
  dbRefusal?: string;
}

/**
 * Runs `checkBoot()` of the project's own core on the sandboxed input, then the host plugin's `hostChecks` and the checks
 * that would only repeat a log line at each start: mixed versions, and content the site no longer declares.
 */
export async function inspectProject(
  options: ProjectOptions,
): Promise<{ ok: true; value: Inspection } | PrepareFailure> {
  return withProject(options, async (prepared) => {
    if (prepared.project === undefined || prepared.box === undefined)
      return {
        prepared: { ...prepared, issues: remapPaths(prepared.issues, prepared.scratchDir, prepared.root) },
        host: [],
        notes: [],
      };
    const { modules } = prepared.box.input.config;
    const undeclared: HostProblem[] = [];
    const notes: ContentNote[] = [];
    if (options.db !== undefined) {
      const target = sandboxedDatabaseFile(prepared.box.input);
      if (!target.ok) return { prepared, host: [], notes, dbRefusal: target.message };
      copyDatabase(options.db, target.file);
      for (const { severity, message, suggestion } of await undeclaredContentOf(
        modules,
        prepared.scratchDir,
        target.file,
      )) {
        if (severity === "info") notes.push({ code: "undeclared-content", message, hint: suggestion });
        else
          undeclared.push({
            code: "undeclared-content",
            severity: "warning",
            owner: "kestrel",
            reason: message,
            hint: suggestion,
          });
      }
    }
    const bootCheck = await prepared.core.checkBoot(
      { ...prepared.box.input, root: prepared.scratchDir, logger: prepared.core.silentLogger },
      { setup: prepared.box.setup },
    );
    const host: HostProblem[] = [];
    const plugin = prepared.plugin?.plugin;
    if (plugin?.hostChecks !== undefined) {
      try {
        host.push(...(await plugin.hostChecks(prepared.project, bootCheck)));
      } catch (err) {
        host.push({
          code: "host-checks-failed",
          severity: "error",
          owner: prepared.plugin?.package ?? "host",
          reason: `hostChecks() threw: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    host.push(
      ...mixedVersionProblems({
        root: prepared.root,
        ...(prepared.plugin === undefined ? {} : { hostPackage: prepared.plugin.package }),
        ...(bootCheck.manifest === undefined ? {} : { manifest: bootCheck.manifest }),
      }),
    );
    host.push(
      ...(bootCheck.manifest === undefined ? [] : undeclaredReadProblems(modules, bootCheck.manifest)),
      ...undeclared,
    );
    const { scratchDir, root } = prepared;
    const remapped: PreparedProject = { ...prepared, issues: remapPaths(prepared.issues, scratchDir, root) };
    return {
      prepared: remapped,
      bootCheck: remapPaths(bootCheck, scratchDir, root),
      host: remapPaths(host, scratchDir, root),
      notes: remapPaths(notes, scratchDir, root),
    };
  });
}
