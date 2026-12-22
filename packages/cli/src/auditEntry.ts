import { randomUUID } from "node:crypto";
import type { Kestrel, PipelineDefinition } from "@michaelthielemann/kestrel";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import { stepPrefix } from "@michaelthielemann/kestrel/defineModule";
import { LATE, within } from "./bounded.ts";
import { moduleClosure, type ListedModule } from "./moduleClosure.ts";
import type { ProjectCore } from "./projectCore.ts";

const AUDIT_PREFIX = "audit";
const RECORD_STEP = `${AUDIT_PREFIX}.record`;
const THREW = /^pipeline "([^"]+)" step "\1" threw$/;
/** How long a boot with the audit module may take before the command gives up on it. */
export const BOOT_WAIT_SECONDS = 10;

/** The booted project, and how an audit entry can be written in it: a `record` function, the reason why none can, or neither without an audit module. */
export interface AuditedBoot {
  readonly kestrel: Kestrel;
  readonly record?: (event: string, accountId: string) => Promise<string | undefined>;
  readonly unavailable?: string;
  /** What the step of a one-step pipeline named after it threw last, on one line. */
  readonly cause: (step: string) => string | undefined;
}

/** A boot that never settled; `audit` is the `use` of the audit module that was part of it. */
export interface HungBoot {
  readonly audit: string;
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
): Promise<AuditedBoot | HungBoot> {
  const thrown = new Map<string, string>();
  const cause = (step: string): string | undefined => thrown.get(step);
  const logger = {
    ...core.silentLogger,
    error(message: string, data?: Record<string, unknown>): void {
      const step = THREW.exec(message)?.[1];
      if (step !== undefined && typeof data?.message === "string") thrown.set(step, data.message.replace(/\s+/g, " "));
    },
  };
  const start = (wanted: ReadonlySet<string>, run: readonly PipelineDefinition[]): Promise<Kestrel> =>
    core.boot({ config: { ...config, modules: config.modules.filter((entry) => wanted.has(entry.use)), triggers: [], http: null }, modules, pipelines: run, logger, root });
  const audit = listed.find((entry) => stepPrefix(entry.module.name) === AUDIT_PREFIX);
  if (audit === undefined) return { kestrel: await start(uses, pipelines), cause };
  try {
    const needed = audit.module.requires.flatMap((contract) => moduleClosure(listed, contract.name));
    const kestrel = await within(start(new Set([...uses, audit.use, ...needed]), [...pipelines, { name: RECORD_STEP, steps: [RECORD_STEP] }]), BOOT_WAIT_SECONDS);
    if (kestrel === LATE) return { audit: audit.use };
    return kestrel.steps.has(RECORD_STEP) ? { kestrel, cause, record: recorder(kestrel, cause) } : { kestrel, cause };
  } catch (err) {
    if (err instanceof core.KestrelBootError && err.code === "instance-locked") throw err;
    const kestrel = await start(uses, pipelines);
    const noRecordStep = err instanceof core.KestrelBootError && err.code === "unknown-step" && err.reason.includes(`"${RECORD_STEP}"`);
    return noRecordStep ? { kestrel, cause } : { kestrel, cause, unavailable: reasonOf(core, err) };
  }
}
