import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { hostFacts, type HostFacts } from "./hostFacts.ts";
import { cliVersion } from "./usage.ts";

/** The package behind `kestrel status`, `backup`, `restore` and `update`; the CLI loads it only when one of them runs. */
export const OPS_PACKAGE = "@michaelthielemann/kestrel-ops";

type Runner = (argv: readonly string[]) => Promise<number>;

const isHelp = (argv: readonly string[]): boolean => argv.includes("--help") || argv.includes("-h");

const VALUE_FLAGS = new Set(["--env", "--kind", "--backup", "--to", "--answers", "--at", "--generation"]);

function operands(argv: readonly string[]): string[] {
  const found: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (VALUE_FLAGS.has(arg)) i += 1;
    else if (!arg.startsWith("--")) found.push(arg);
  }
  return found;
}

const READS_HOST_FACTS: ReadonlySet<string | undefined> = new Set(["create", "prune"]);

const readsHostFacts = (command: string, argv: readonly string[]): boolean =>
  command === "status" || command === "restore" || (command === "backup" && READS_HOST_FACTS.has(operands(argv)[0]));

interface LoadedOps {
  version: string;
  runOps: (argv: readonly string[], options?: { host: HostFacts }) => Promise<number>;
  runUpdate: Runner | null;
}

const isRunner = (value: unknown): value is Runner => typeof value === "function";
const isOpsRunner = (value: unknown): value is LoadedOps["runOps"] => typeof value === "function";

function resolveFrom(base: string): string | null {
  try {
    return createRequire(base).resolve(`${OPS_PACKAGE}/run`);
  } catch {
    return null;
  }
}

function versionNear(file: string): string {
  for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) continue;
    const pkg: unknown = JSON.parse(readFileSync(manifest, "utf8"));
    if (Reflect.get(Object(pkg), "name") !== OPS_PACKAGE) continue;
    const version: unknown = Reflect.get(Object(pkg), "version");
    return typeof version === "string" ? version : "unknown";
  }
  return "unknown";
}

async function loadOps(root: string): Promise<LoadedOps | null> {
  const file = resolveFrom(join(root, "package.json")) ?? resolveFrom(import.meta.url);
  if (file === null) return null;
  const version = versionNear(file);
  const mod: unknown = await import(pathToFileURL(file).href).catch((cause: unknown) => {
    throw new Error(
      `${OPS_PACKAGE} ${version} at ${file} cannot be loaded: ${cause instanceof Error ? cause.message : String(cause)}\nhint: install the dependencies of the project again`,
      { cause },
    );
  });
  const runOps: unknown = Reflect.get(Object(mod), "runOps");
  const runUpdate: unknown = Reflect.get(Object(mod), "runUpdate");
  if (!isOpsRunner(runOps))
    throw new Error(
      `${OPS_PACKAGE} ${version} at ${file} exports no runOps, so it runs none of these commands\nhint: install ${OPS_PACKAGE} in the version of kestrel-cli, ${cliVersion()}`,
    );
  return { version, runOps, runUpdate: isRunner(runUpdate) ? runUpdate : null };
}

/**
 * Runs `kestrel <command> ...argv` through the kestrel-ops installed for the project in the current directory, or next
 * to the CLI; without one it explains how to install it and answers 2. `status`, `backup create`, `backup prune` and
 * `restore` hand it the facts of the project's host plugin. `backup create` ends with 2 when that plugin is refused;
 * the others go on without its facts and name the reason, so a broken project never blocks the way back.
 */
export async function runOpsCommand(
  command: "status" | "backup" | "restore" | "update",
  argv: readonly string[],
): Promise<number> {
  const ops = await loadOps(process.cwd());
  if (ops === null) {
    process.stderr.write(
      `kestrel ${command} needs ${OPS_PACKAGE}, which is not installed in this project.\nInstall it as a development dependency, together with the target package kestrel.environments.json names:\n  pnpm add -D ${OPS_PACKAGE}\n`,
    );
    return 2;
  }
  if (command !== "update") {
    if (!readsHostFacts(command, argv) || isHelp(argv)) return ops.runOps([command, ...argv]);
    const needsFacts = command === "backup" && operands(argv)[0] === "create";
    const facts = await hostFacts(process.cwd()).catch((cause: unknown) => {
      if (needsFacts) throw cause;
      return { ok: false as const, message: cause instanceof Error ? cause.message : String(cause) };
    });
    if (!facts.ok) {
      if (!needsFacts) return ops.runOps([command, ...argv], { host: { unavailable: facts.message } });
      process.stderr.write(`kestrel ${command}: ${facts.message}\n`);
      return 2;
    }
    if (needsFacts)
      for (const host of facts.outdated)
        process.stderr.write(`kestrel backup: ${host.message}; the backup goes on without that host's facts\n`);
    return ops.runOps([command, ...argv], { host: facts.facts });
  }
  if (ops.runUpdate === null) {
    process.stderr.write(
      `kestrel update: the installed ${OPS_PACKAGE} ${ops.version} has no update assistant; status, backup and restore work with it.\nhint: install ${OPS_PACKAGE} in the version of kestrel-cli, ${cliVersion()}\n`,
    );
    return 2;
  }
  return ops.runUpdate(argv);
}
