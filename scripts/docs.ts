#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  boot,
  loadConfig,
  loadModules,
  loadPipelines,
  type Manifest,
  type ModuleDefinition,
} from "../packages/core/src/index.ts";
import { buildManifest } from "../packages/core/src/describe.ts";
import { stepPrefix } from "../packages/core/src/defineModule.ts";
import { StepRegistry } from "../packages/core/src/registry.ts";
import { generateOpenApi } from "../packages/openapi/index.ts";
import {
  collectingLogger,
  formatBootWarning,
  orderPackages,
  portabilityOf,
  render,
  rootTable,
  splice,
  unexpectedBootWarnings,
  unexpectedLogEntries,
  type BootWarningKey,
  type LogEntry,
  type PackageInfo,
  type Section,
} from "./docs-render.ts";

const ALLOWED_BOOT_WARNINGS: readonly BootWarningKey[] = [];
const DEMO_ADMIN_WARNING_PREFIX = "authn/multi: only one active account holds";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const example = join(workspace, "examples", "minimal");
const check = process.argv.includes("--check");

interface Package {
  dir: string;
  name: string;
}

function rel(file: string): string {
  return file.slice(workspace.length + 1);
}

function packages(): Package[] {
  return readdirSync(join(workspace, "packages"))
    .map((dir) => join(workspace, "packages", dir))
    .filter((dir) => existsSync(join(dir, "module.ts")) && existsSync(join(dir, "package.json")))
    .map((dir) => ({
      dir,
      name: (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string }).name,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function allPackages(): PackageInfo[] {
  const all = readdirSync(join(workspace, "packages"))
    .map((dir) => join(workspace, "packages", dir))
    .filter((dir) => existsSync(join(dir, "package.json")))
    .map((dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageInfo);
  return orderPackages(all);
}

class UnexpectedBootWarnings extends Error {}

interface ExampleOutputs {
  manifest: Manifest;
  openapi: Record<string, unknown>;
}

async function exampleOutputs(): Promise<ExampleOutputs> {
  const config = await loadConfig(join(example, "kestrel.config.ts"));
  const modules = await loadModules(example, config);
  const pipelines = await loadPipelines(example, config.pipelinesDir ?? "./pipelines");
  const logged: LogEntry[] = [];
  const kestrel = await boot({
    config: { ...config, http: null },
    modules: modules,
    pipelines,
    logger: collectingLogger(logged),
    root: example,
  });
  try {
    const unexpectedWarnings = unexpectedBootWarnings(kestrel.warnings, ALLOWED_BOOT_WARNINGS);
    const remaining = unexpectedLogEntries(logged, kestrel.warnings);
    const demoAdminWarnings = remaining.filter((entry) => entry.message.startsWith(DEMO_ADMIN_WARNING_PREFIX));
    if (demoAdminWarnings.length !== 1)
      throw new UnexpectedBootWarnings(
        `example config must log the single-admin warning exactly once, it logged it ${demoAdminWarnings.length} times`,
      );
    const unexpectedLogs = remaining.filter((entry) => !demoAdminWarnings.includes(entry));
    if (unexpectedWarnings.length > 0 || unexpectedLogs.length > 0) {
      const lines = [
        ...unexpectedWarnings.map((w) => `  ${formatBootWarning(w)}`),
        ...unexpectedLogs.map((e) => `  ${e.level}: ${e.message}`),
      ];
      throw new UnexpectedBootWarnings(`example config produced unexpected boot warnings:\n${lines.join("\n")}`);
    }
    const pkg = JSON.parse(readFileSync(join(example, "package.json"), "utf8")) as { name?: string; version?: string };
    const openapi = generateOpenApi(kestrel, {
      title: pkg.name ?? "Kestrel",
      version: pkg.version ?? "0.0.0",
      servers: ["http://127.0.0.1:4000"],
    });
    return { manifest: kestrel.describe(), openapi };
  } finally {
    await kestrel.stop().catch(() => undefined);
  }
}

function registerStandaloneSteps(registry: StepRegistry, mod: ModuleDefinition): void {
  if (!mod.steps) return;
  try {
    registry.register(mod.name, stepPrefix(mod.name), mod.steps(undefined), mod.describe?.(undefined) ?? {});
  } catch {
    return;
  }
}

async function standalone(pkg: Package): Promise<Section> {
  const mod = (await import(pathToFileURL(join(pkg.dir, "module.ts")).href)) as { default: ModuleDefinition };
  const registry = new StepRegistry();
  registerStandaloneSteps(registry, mod.default);
  const manifest = buildManifest({
    root: pkg.dir,
    modules: [mod.default],
    uses: [pkg.name],
    rawConfigs: new Map(),
    contracts: [],
    steps: registry,
    pipelines: new Map(),
    triggers: { http: [], events: [], crons: [] },
  });
  return { module: manifest.modules[0]!, steps: manifest.steps, manifest: null };
}

async function main(): Promise<void> {
  const { manifest, openapi } = await exampleOutputs();
  const byUse = new Map(manifest.modules.map((m) => [m.use, m]));
  const outputs = new Map<string, string>();
  for (const pkg of packages()) {
    const readmeFile = join(pkg.dir, "README.md");
    const module = byUse.get(pkg.name);
    const section: Section = module
      ? { module, steps: manifest.steps.filter((s) => s.module === module.name), manifest }
      : await standalone(pkg);
    outputs.set(
      readmeFile,
      splice(
        existsSync(readmeFile) ? readFileSync(readmeFile, "utf8") : `# ${section.module.name}\n`,
        render(section),
        rel(readmeFile),
      ),
    );
  }
  outputs.set(join(example, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  outputs.set(join(example, "openapi.json"), `${JSON.stringify(openapi, null, 2)}\n`);
  const portabilityRows = manifest.steps.map((s) => `| \`${s.name}\` | ${portabilityOf(s.name)} |`);
  const portabilityDoc = [
    "# Step portability",
    "",
    "Generated from the manifest of `examples/minimal`. Three states, derived from a step's name and",
    "the declared step sets (`@michaelthielemann/kestrel-contracts/helpers/steps`): **portable** (a member of a",
    "declared step set — every provider of that role registers it), **beside** (its prefix is governed",
    "by a step set but it is not a member — provider-specific), **none** (no step set governs its",
    "prefix).",
    "",
    "| Step | State |",
    "|---|---|",
    ...portabilityRows,
    "",
  ];
  outputs.set(join(workspace, "docs", "step-portability.md"), portabilityDoc.join("\n"));
  const rootReadmeFile = join(workspace, "README.md");
  outputs.set(
    rootReadmeFile,
    splice(readFileSync(rootReadmeFile, "utf8"), rootTable(allPackages()), rel(rootReadmeFile)),
  );

  const drifted = [...outputs]
    .filter(([file, content]) => !existsSync(file) || readFileSync(file, "utf8") !== content)
    .map(([file]) => rel(file));
  if (check) {
    if (drifted.length > 0) {
      console.error(
        `docs drifted from the manifest, run \`pnpm docs:generate\`:\n${drifted.map((f) => `  ${f}`).join("\n")}`,
      );
      process.exit(1);
    }
    console.log(`docs match the manifest (${outputs.size} files)`);
  } else {
    for (const [file, content] of outputs) writeFileSync(file, content);
    console.log(`wrote ${drifted.length} of ${outputs.size} files`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    await main();
  } catch (err) {
    console.error(err instanceof UnexpectedBootWarnings ? err.message : err);
    process.exit(1);
  }
}
