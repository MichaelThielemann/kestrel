import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { constants } from "node:os";
import { resolve } from "node:path";
import { importProjectCore, type ProjectCore } from "../projectCore.ts";

const FATAL_TIMEOUT_MS = 5_000;
const TEARDOWN_LIMIT_MS = 30 * 60_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const FATAL_HANDLERS = Symbol.for("kestrel.fatalHandlers");

type Kestrel = Awaited<ReturnType<ProjectCore["boot"]>>;

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hostPackage(root: string): string | undefined {
  const rootPkgFile = resolve(root, "package.json");
  const pkg = readJson(rootPkgFile);
  if (!isRecord(pkg)) return undefined;
  for (const block of [pkg.dependencies, pkg.devDependencies]) {
    if (!isRecord(block)) continue;
    for (const name of Object.keys(block)) {
      let file: string | undefined;
      try {
        file = findPackageJSON(name, rootPkgFile);
      } catch {
        continue;
      }
      const dep = file === undefined ? undefined : readJson(file);
      if (isRecord(dep) && isRecord(dep.kestrel) && typeof dep.kestrel.plugin === "string") return name;
    }
  }
  return undefined;
}

function thrownData(core: ProjectCore, thrown: unknown): Record<string, unknown> {
  return core.errorData?.(thrown) ?? { error: String(thrown) };
}

function endWhenAbandoned(core: ProjectCore): (last?: () => void) => void {
  let watching = false;
  return (last) => {
    if (watching) return;
    watching = true;
    process.once("beforeExit", () => {
      core.consoleLogger.error("shutdown did not end and nothing is left that could end it, ending the process", {
        reason: "shutdown-abandoned",
        hint: "a run or a module's teardown waits for a promise that never settles; make it settle, and check that the last changes reached the replica",
      });
      last?.();
      process.exit(1);
    });
  };
}

function limitShutdown(core: ProjectCore, drainMs: number, after: string, last?: () => void): void {
  const limitMs = Math.min(drainMs + TEARDOWN_LIMIT_MS, MAX_TIMER_MS);
  setTimeout(() => {
    core.consoleLogger.error(`shutdown after ${after} did not end, ending the process`, {
      reason: "shutdown-hung",
      seconds: limitMs / 1000,
      drainSeconds: drainMs / 1000,
      hint: "either the drain is not over (split the pipeline that runs longer than drainSeconds) or a module's teardown does not settle (fix that teardown); see the errors logged before, and check that the last changes reached the replica",
    });
    last?.();
    process.exit(1);
  }, limitMs).unref();
}

function installFatalHandlers(
  core: ProjectCore,
  kestrel: Kestrel,
  signalled: () => boolean,
  watch: (last?: () => void) => void,
): void {
  if (Reflect.get(process, FATAL_HANDLERS) === true) return;
  Reflect.set(process, FATAL_HANDLERS, true);
  const fatal = (event: "unhandledRejection" | "uncaughtException") => (thrown: unknown) => {
    core.consoleLogger.error(event, thrownData(core, thrown));
    process.exitCode = 1;
    watch();
    const exit = () => process.exit(1);
    limitShutdown(core, signalled() ? kestrel.config.shutdownTimeoutMs : FATAL_TIMEOUT_MS, "an unhandled error");
    void kestrel.stop({ timeoutMs: FATAL_TIMEOUT_MS }).then(exit, exit);
  };
  process.on("unhandledRejection", fatal("unhandledRejection"));
  process.on("uncaughtException", fatal("uncaughtException"));
}

function logNotDrained(core: ProjectCore, signal?: NodeJS.Signals): void {
  core.consoleLogger.error("shutdown deadline hit with runs or connections still open, closing anyway", {
    signal,
    hint: "raise shutdownTimeoutMs, or split the pipeline that runs longer",
  });
}

function installShutdown(core: ProjectCore, watch: () => void) {
  let kestrel: Kestrel | undefined;
  let received: NodeJS.Signals | undefined;
  let failed = false;
  const startAbandoned = () => {
    core.consoleLogger.error("kestrel did not finish starting and nothing is left that could finish it", {
      reason: "startup-abandoned",
      signal: received,
      hint: "the config, a module file, a module's setup or a trigger waits for a promise that never settles; make it settle, or give its call a timeout",
    });
    process.exit(1);
  };
  const stop = (instance: Kestrel, signal: NodeJS.Signals) => {
    watch();
    core.consoleLogger.info("kestrel stopping", { signal });
    void instance.stop().then(
      ({ drained }) => {
        if (!drained) logNotDrained(core, signal);
        process.exit(drained ? (process.exitCode ?? 0) : 1);
      },
      (err: unknown) => {
        core.consoleLogger.error("shutdown failed", { signal, ...thrownData(core, err) });
        process.exit(1);
      },
    );
  };
  const receive = (signal: NodeJS.Signals) => () => {
    const first = received === undefined;
    received ??= signal;
    if (process.pid === 1) process.once(signal, () => process.exit(128 + constants.signals[signal]));
    if (kestrel !== undefined) stop(kestrel, signal);
    else if (failed) core.consoleLogger.info("kestrel stopping", { signal });
    else {
      core.consoleLogger.info("kestrel stops once the start-up has ended", { signal });
      if (first) process.once("beforeExit", startAbandoned);
    }
  };
  process.once("SIGINT", receive("SIGINT"));
  process.once("SIGTERM", receive("SIGTERM"));
  return {
    signalled: () => received !== undefined,
    failed(): void {
      failed = true;
      process.off("beforeExit", startAbandoned);
    },
    booted(instance: Kestrel): void {
      process.off("beforeExit", startAbandoned);
      kestrel = instance;
      if (received !== undefined) stop(instance, received);
    },
  };
}

async function endFailedStart(
  core: ProjectCore,
  kestrel: Kestrel,
  signalled: () => boolean,
  watch: (last?: () => void) => void,
  cause: Record<string, unknown>,
): Promise<never> {
  const report = () => core.consoleLogger.error("boot failed", cause);
  const drainMs = signalled() ? kestrel.config.shutdownTimeoutMs : FATAL_TIMEOUT_MS;
  core.consoleLogger.error("kestrel could not start, tearing the modules down", cause);
  watch(report);
  installFatalHandlers(core, kestrel, signalled, watch);
  limitShutdown(core, drainMs, "a failed start", report);
  try {
    const { drained } = await kestrel.stop({ timeoutMs: drainMs });
    if (!drained) logNotDrained(core);
  } catch (err) {
    core.consoleLogger.error("shutdown failed", thrownData(core, err));
  }
  report();
  process.exit(1);
}

/** `kestrel start`: boots the project in the process cwd with its own core and starts the triggers. */
export async function run(argv: readonly string[]): Promise<number | undefined> {
  if (argv.length > 0) {
    process.stderr.write(
      `kestrel start: unexpected argument "${argv[0] ?? ""}"; start takes no options and runs in the current directory\n`,
    );
    return 2;
  }
  const root = process.cwd();
  const resolved = await importProjectCore(root);
  if (!resolved.ok) {
    process.stderr.write(`kestrel start: ${resolved.message}\n`);
    return 2;
  }
  const core = resolved.core;
  const watch = endWhenAbandoned(core);
  const shutdown = installShutdown(core, watch);
  let booted: Kestrel | undefined;
  try {
    const config = await core.loadConfig(resolve(root, "kestrel.config.ts"));
    const modules = await core.loadModules(root, config);
    const pipelines = await core.loadPipelines(root, config.pipelinesDir ?? "./pipelines");
    if (shutdown.signalled()) {
      core.consoleLogger.info("kestrel stopped before the boot, nothing was set up");
      process.exit(0);
    }
    const kestrel = await core.boot({
      config,
      modules,
      pipelines,
      logger: core.consoleLogger,
      root,
      localStart: core.localStartRequested?.() === true,
    });
    booted = kestrel;
    core.writeBootReport?.(kestrel);
    if (!shutdown.signalled()) await kestrel.start();
    installFatalHandlers(core, kestrel, shutdown.signalled, watch);
    const stopping = shutdown.signalled();
    shutdown.booted(kestrel);
    if (stopping) return undefined;
    core.consoleLogger.info("kestrel started", {
      modules: config.modules.length,
      pipelines: kestrel.pipelines.size,
      triggers: kestrel.config.triggers.length,
    });
    return undefined;
  } catch (err) {
    const host = hostPackage(root);
    const hint = host === undefined ? {} : { hint: `this project is started by its host package "${host}"` };
    const cause =
      err instanceof core.KestrelBootError
        ? { module: err.module, code: err.code, reason: err.reason, ...hint }
        : { ...thrownData(core, err), ...hint };
    shutdown.failed();
    if (booted !== undefined) return endFailedStart(core, booted, shutdown.signalled, watch, cause);
    core.consoleLogger.error("boot failed", cause);
    process.exit(1);
  }
}
