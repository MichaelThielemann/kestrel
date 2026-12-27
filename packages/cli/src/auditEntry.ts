import { randomUUID } from "node:crypto";
import type { Kestrel, ModuleDefinition, PipelineDefinition } from "@michaelthielemann/kestrel";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import { stepPrefix } from "@michaelthielemann/kestrel/defineModule";
import { LATE, within } from "./bounded.ts";
import { moduleClosure, type ListedModule } from "./moduleClosure.ts";
import type { ProjectCore } from "./projectCore.ts";

const AUDIT_PREFIX = "audit";
const RECORD_STEP = `${AUDIT_PREFIX}.record`;
const THREW = /^pipeline "([^"]+)" step "\1" threw /;
const SETUP_WAIT_SECONDS = 10;

/** The booted project, and how an audit entry can be written in it: a `record` function, the reason why none can, or neither without an audit module. */
export interface AuditedBoot {
  readonly kestrel: Kestrel;
  readonly record?: (event: string, accountId: string) => Promise<string | undefined>;
  readonly unavailable?: string;
  /** What the step of a one-step pipeline named after it threw last, on one line. */
  readonly cause: (step: string) => string | undefined;
  /** A `setup()` that was given up on may still hold the process open, so it has to be ended. */
  readonly stuck?: boolean;
}

function reasonOf(core: ProjectCore, err: unknown): string {
  if (err instanceof core.KestrelBootError) return `boot failed in ${err.module}: ${err.reason}`;
  return err instanceof Error ? err.message : String(err);
}

function recorder(kestrel: Kestrel, cause: AuditedBoot["cause"]): NonNullable<AuditedBoot["record"]> {
  return async (event, accountId) => {
    const ran = await kestrel.run(RECORD_STEP, {
      trigger: { kind: "event", name: event },
      payload: { eventId: randomUUID(), event, at: Date.now(), identity: { id: "cli" }, params: { id: accountId } },
    });
    return ran.status === 200 ? undefined : (cause(RECORD_STEP) ?? ran.error ?? `status ${ran.status}`);
  };
}

/**
 * Boots `uses` of the project's modules with `pipelines`, and the audit module with `audit.record` beside them
 * when the project has one. An audit module that stops the boot is left out, so it never stands in the way of
 * the command; a database another process holds is still refused.
 */
export async function bootAudited(
  core: ProjectCore,
  root: string,
  config: KestrelConfigInput,
  modules: Awaited<ReturnType<ProjectCore["loadModules"]>>,
  listed: readonly ListedModule[],
  uses: ReadonlySet<string>,
  pipelines: readonly PipelineDefinition[],
): Promise<AuditedBoot> {
  const thrown = new Map<string, string>();
  const cause = (step: string): string | undefined => thrown.get(step);
  const logger = {
    ...core.silentLogger,
    error(message: string, data?: Record<string, unknown>): void {
      const step = THREW.exec(message)?.[1];
      if (step !== undefined && typeof data?.error === "string") thrown.set(step, data.error.replace(/\s+/g, " "));
    },
  };
  const start = (wanted: ReadonlySet<string>, run: readonly PipelineDefinition[], loaded = modules): Promise<Kestrel> =>
    core.boot({
      config: { ...config, modules: config.modules.filter((entry) => wanted.has(entry.use)), triggers: [], http: null },
      modules: loaded,
      pipelines: run,
      logger,
      root,
    });
  const audit = listed.find((entry) => stepPrefix(entry.module.name) === AUDIT_PREFIX);
  if (audit === undefined) return { kestrel: await start(uses, pipelines), cause };
  let stuck = false;
  const bounded = (module: ModuleDefinition): ModuleDefinition => ({
    ...module,
    async setup(...args: Parameters<ModuleDefinition["setup"]>) {
      const instance = await within(Promise.resolve(module.setup(...args)), SETUP_WAIT_SECONDS);
      if (instance !== LATE) return instance;
      stuck = true;
      throw new Error(`it did not finish within ${SETUP_WAIT_SECONDS} s`);
    },
    ...(module.teardown === undefined
      ? {}
      : {
          async teardown(...args: Parameters<NonNullable<ModuleDefinition["teardown"]>>) {
            if ((await within(Promise.resolve(module.teardown?.(...args)))) === LATE) stuck = true;
          },
        }),
  });
  try {
    const needed = audit.module.requires.flatMap((contract) => moduleClosure(listed, contract.name));
    const wanted = new Set([...uses, audit.use, ...needed]);
    const auditOnly = Object.fromEntries(
      Object.entries(modules).map(([use, module]) => [
        use,
        wanted.has(use) && !uses.has(use) ? bounded(module) : module,
      ]),
    );
    const kestrel = await start(wanted, [...pipelines, { name: RECORD_STEP, steps: [RECORD_STEP] }], auditOnly);
    return kestrel.steps.has(RECORD_STEP) ? { kestrel, cause, record: recorder(kestrel, cause) } : { kestrel, cause };
  } catch (err) {
    if (err instanceof core.KestrelBootError && err.code === "instance-locked") throw err;
    const kestrel = await start(uses, pipelines);
    const noRecordStep =
      err instanceof core.KestrelBootError && err.code === "unknown-step" && err.reason.includes(`"${RECORD_STEP}"`);
    return noRecordStep ? { kestrel, cause, stuck } : { kestrel, cause, stuck, unavailable: reasonOf(core, err) };
  }
}
