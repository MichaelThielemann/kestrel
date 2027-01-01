import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Kestrel, StopOptions, StopResult } from "./boot.ts";
import type { KestrelConfig } from "./defineConfig.ts";
import type { EventEntry, InstanceHealth, ModuleDefinition } from "./defineModule.ts";
import { detachAll, type Stopper } from "./detach.ts";
import { errorData } from "./errorData.ts";
import { KestrelBootError } from "./errors.ts";
import { logWarn, type Logger } from "./logger.ts";
import type { ActiveRunTracker } from "./runner.ts";
import { startCron, type CronEntry } from "./triggers/cron.ts";
import { createHttpServer, type Route } from "./triggers/http.ts";
import { listen } from "./triggers/listen.ts";

function settledWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function drainConnections(server: Server, closing: Promise<void>, deadline: number): Promise<boolean> {
  let closed = false;
  void closing.then(() => {
    closed = true;
  });
  while (!closed && Date.now() < deadline) {
    server.closeIdleConnections();
    await settledWithin(closing, Math.min(50, deadline - Date.now()));
  }
  return closed;
}

const LEAST_TEARDOWN_MS = 1_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Tears down every module that has an instance, in reverse boot order; a failing one is logged and the rest goes on.
 * With a `deadline` (epoch milliseconds) each teardown is told what is left of it.
 */
export async function teardownAll(
  ordered: readonly ModuleDefinition[],
  instances: ReadonlyMap<ModuleDefinition, unknown>,
  logger: Logger,
  deadline?: number,
): Promise<void> {
  for (const mod of [...ordered].reverse()) {
    if (!mod.teardown || !instances.has(mod)) continue;
    try {
      const left = deadline === undefined ? undefined : Math.max(LEAST_TEARDOWN_MS, deadline - Date.now());
      await mod.teardown(
        instances.get(mod),
        left === undefined ? undefined : { timeoutMs: Math.min(left, MAX_TIMER_MS) },
      );
    } catch (err) {
      logger.error(`teardown failed for module "${mod.name}"`, { module: mod.name, ...errorData(err) });
    }
  }
}

function quiesceAll(
  ordered: readonly ModuleDefinition[],
  instances: ReadonlyMap<ModuleDefinition, unknown>,
  logger: Logger,
): void {
  for (const mod of [...ordered].reverse()) {
    if (!mod.quiesce || !instances.has(mod)) continue;
    try {
      mod.quiesce(instances.get(mod));
    } catch (err) {
      logger.error(`quiesce failed for module "${mod.name}"`, { module: mod.name, ...errorData(err) });
    }
  }
}

interface LifecycleParts {
  config: KestrelConfig;
  logger: Logger;
  localStart: boolean;
  ordered: readonly ModuleDefinition[];
  instances: ReadonlyMap<ModuleDefinition, unknown>;
  stoppers: Stopper[];
  routes: Route[];
  crons: CronEntry[];
  events: readonly EventEntry[];
  eventHook: ModuleDefinition | undefined;
  health: () => InstanceHealth;
  runs: ActiveRunTracker;
  run: Kestrel["run"];
}

/** What {@link createLifecycle} answers: `start()` and `stop()` of a booted instance. */
export interface Lifecycle extends Pick<Kestrel, "start" | "stop"> {
  /** Whether the modules are being or have been torn down. */
  tornDown(): boolean;
}

/** Starts the triggers of a booted instance and shuts it down once. */
export function createLifecycle(parts: LifecycleParts): Lifecycle {
  const { config, logger, localStart, ordered, instances, stoppers, routes, crons, events, eventHook } = parts;
  const { health, runs, run } = parts;
  let server: Server | undefined;
  const cronStoppers: Array<() => void> = [];
  let starting: Promise<unknown> | undefined;
  let stopping: Promise<StopResult> | undefined;
  let torndown = false;

  const startTriggers = async (): Promise<{ http?: AddressInfo }> => {
    const started: { http?: AddressInfo } = {};
    const background = !localStart;
    if (!background)
      logWarn(
        logger,
        "local start: scheduled and event-triggered pipelines are off, and the modules leave stores shared with the deployed app alone, so the database is neither replicated nor backed up",
        { hint: "unset KESTREL_LOCAL_START when this is the deployed app" },
      );
    if (background && events.length > 0 && eventHook?.triggers?.event)
      stoppers.push({
        module: eventHook.name,
        stop: eventHook.triggers.event(instances.get(eventHook), events, run, logger),
      });
    if (background && crons.length > 0)
      cronStoppers.push(startCron(crons, run, logger, undefined, config.longRunThresholdMs, config.cron?.timezone));
    const http = config.http;
    if (http !== null) {
      const listener = createHttpServer(routes, run, logger, {
        maxBodyBytes: http.maxBodyBytes,
        maxJsonBodyBytes: http.maxJsonBodyBytes,
        maxBufferedBodyBytes: http.maxBufferedBodyBytes,
        multipart: http.multipart,
        trustProxy: http.trustProxy,
        proxyHops: http.proxyHops,
        ...(http.trustedHeader === undefined ? {} : { trustedHeader: http.trustedHeader }),
        trustedProxies: http.trustedProxies,
        allow: http.allow,
        healthPath: http.healthPath,
        health,
        inlineTypes: http.inlineTypes,
        timeouts: http.timeouts,
        ...(http.corsOrigin === undefined ? {} : { corsOrigin: http.corsOrigin }),
      });
      started.http = await listen(listener, http.port, http.host);
      server = listener;
      logger.info(`http listening on ${started.http.address}:${started.http.port}`, { routes: routes.length });
    }
    return started;
  };

  const shutDown = async (options: StopOptions): Promise<StopResult> => {
    quiesceAll(ordered, instances, logger);
    for (const stop of cronStoppers.splice(0)) stop();
    const deadline = Date.now() + (options.timeoutMs ?? config.shutdownTimeoutMs);
    if (starting) await starting.catch(() => {});
    let httpError: Error | undefined;
    const s = server;
    server = undefined;
    let closing: Promise<void> | undefined;
    if (s) {
      closing = new Promise<void>((resolve, reject) => s.close((err) => (err ? reject(err) : resolve()))).catch(
        (err: unknown) => {
          httpError = err instanceof Error ? err : new Error(String(err));
        },
      );
    }
    let drained = await runs.drain(deadline - Date.now());
    if (s && closing) {
      drained = (await drainConnections(s, closing, deadline)) && drained;
      s.closeAllConnections();
      await closing;
    }
    while (runs.active() > 0) {
      if (Date.now() >= deadline || !(await runs.drain(deadline - Date.now()))) {
        drained = false;
        break;
      }
    }
    detachAll(stoppers, logger);
    torndown = true;
    await teardownAll(ordered, instances, logger, deadline);
    if (httpError) throw httpError;
    return { drained };
  };

  return {
    tornDown: () => torndown,
    start() {
      if (stopping !== undefined)
        return Promise.reject(
          new KestrelBootError(
            "kestrel",
            "start: stop() was called, so the instance is shut down or shutting down and its modules are torn down; boot() a new instance and start that one",
            "start-after-stop",
          ),
        );
      const attempt = startTriggers().finally(() => {
        if (starting === attempt) starting = undefined;
      });
      starting = attempt;
      return attempt;
    },
    stop(options: StopOptions = {}) {
      if (stopping === undefined) {
        let settle: (outcome: Promise<StopResult>) => void = () => {};
        stopping = new Promise<StopResult>((resolve) => {
          settle = resolve;
        });
        settle(shutDown(options));
      }
      return stopping;
    },
  };
}
