import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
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

function endWhenAbandoned(core: ProjectCore): () => void {
  let watching = false;
  return () => {
    if (watching) return;
    watching = true;
    process.once("beforeExit", () => {
      core.consoleLogger.error("shutdown did not end and nothing is left that could end it, ending the process", {
        reason: "shutdown-abandoned",
        hint: "a run or a module's teardown waits for a promise that never settles; make it settle, and check that the last changes reached the replica",
      });
      process.exit(1);
    });
  };
}

function installFatalHandlers(core: ProjectCore, kestrel: Kestrel, signalled: () => boolean, watch: () => void): void {
  if (Reflect.get(process, FATAL_HANDLERS) === true) return;
  Reflect.set(process, FATAL_HANDLERS, true);
  const fatal = (event: "unhandledRejection" | "uncaughtException") => (thrown: unknown) => {
    core.consoleLogger.error(event, thrownData(core, thrown));
    process.exitCode = 1;
    watch();
    const exit = () => process.exit(1);
    const drainMs = signalled() ? kestrel.config.shutdownTimeoutMs : FATAL_TIMEOUT_MS;
    const limitMs = Math.min(drainMs + TEARDOWN_LIMIT_MS, MAX_TIMER_MS);
    setTimeout(() => {
      core.consoleLogger.error("shutdown after an unhandled error did not end, ending the process", {
        reason: "shutdown-hung",
        seconds: limitMs / 1000,
        drainSeconds: drainMs / 1000,
        hint: "either the drain is not over (split the pipeline that runs longer than drainSeconds) or a module's teardown does not settle (fix that teardown); see the errors logged before, and check that the last changes reached the replica",
      });
      exit();
    }, limitMs).unref();
    void kestrel.stop({ timeoutMs: FATAL_TIMEOUT_MS }).then(exit, exit);
  };
  process.on("unhandledRejection", fatal("unhandledRejection"));
  process.on("uncaughtException", fatal("uncaughtException"));
}

function installShutdown(core: ProjectCore, kestrel: Kestrel, watch: () => void): () => boolean {
  let signalled = false;
  const shutdown = (signal: string) => () => {
    signalled = true;
    watch();
    core.consoleLogger.info("kestrel stopping", { signal });
    void kestrel.stop().then(
      ({ drained }) => {
        if (!drained)
          core.consoleLogger.error("shutdown deadline hit with runs or connections still open, closing anyway", {
            signal,
            hint: "raise shutdownTimeoutMs, or split the pipeline that runs longer",
          });
        process.exit(drained ? (process.exitCode ?? 0) : 1);
      },
      (err: unknown) => {
        core.consoleLogger.error("shutdown failed", { signal, ...thrownData(core, err) });
        process.exit(1);
      },
    );
  };
  process.once("SIGINT", shutdown("SIGINT"));
  process.once("SIGTERM", shutdown("SIGTERM"));
  return () => signalled;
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
  try {
    const config = await core.loadConfig(resolve(root, "kestrel.config.ts"));
    const modules = await core.loadModules(root, config);
    const pipelines = await core.loadPipelines(root, config.pipelinesDir ?? "./pipelines");
    const kestrel = await core.boot({
      config,
      modules,
      pipelines,
      logger: core.consoleLogger,
      root,
      localStart: core.localStartRequested?.() === true,
    });
    core.writeBootReport?.(kestrel);
    await kestrel.start();
    const watch = endWhenAbandoned(core);
    const signalled = installShutdown(core, kestrel, watch);
    installFatalHandlers(core, kestrel, signalled, watch);
    core.consoleLogger.info("kestrel started", {
      modules: config.modules.length,
      pipelines: kestrel.pipelines.size,
      triggers: kestrel.config.triggers.length,
    });
    return undefined;
  } catch (err) {
    const host = hostPackage(root);
    const hint = host === undefined ? {} : { hint: `this project is started by its host package "${host}"` };
    if (err instanceof core.KestrelBootError) {
      core.consoleLogger.error("boot failed", { module: err.module, code: err.code, reason: err.reason, ...hint });
    } else {
      core.consoleLogger.error("boot failed", { ...thrownData(core, err), ...hint });
    }
    process.exit(1);
  }
}
