import type { Environment, UpdateSettings } from "./environments.ts";
import { messageOf, notesOf, OpsError } from "./errors.ts";
import type { Interrupt } from "./interrupt.ts";
import type { Journal } from "./journal.ts";
import type { Output } from "./output.ts";
import type { AnswerSource } from "./questions.ts";
import { fixedText, type Redactor } from "./redact.ts";
import type { PollOptions } from "./replica.ts";
import type { ObjectStore } from "./store.ts";
import type { Target, TargetFacts } from "./target.ts";
import type { HostFacts } from "./update/types.ts";
import type { Workspace } from "./workspace.ts";

/** The package whose version decides whether a replica is sealed at teardown. */
export const REPLICATION_PACKAGE = "@michaelthielemann/kestrel-replication-sqlite";

/** Everything a backup, restore or status run works with. */
export interface OpsContext {
  envName: string;
  env: Environment;
  /** The app's bucket, reached with the tool's own credentials. */
  app: ObjectStore;
  /** The bucket of the backup location (often the app's), with the tool's credentials. */
  backups: ObjectStore;
  /** The backup location's prefix in {@link OpsContext.backups}. */
  location: string;
  target: Target;
  /** Facts the host project contributes to an update; its secret variable names also decide which values a backup fingerprints. */
  host?: HostFacts;
  /** The environment's `update` settings of an update command; other commands leave it out and the environment's own apply. */
  update?: UpdateSettings;
  out: Output;
  answers: AnswerSource;
  clock: () => number;
  redactor: Redactor;
  workspace: Workspace;
  runId: string;
  journal: Journal;
  tool: { name: string; version: string };
  /** Versions of the project's packages and the lockfile hash, recorded in each manifest. */
  project: { versions: Record<string, string>; lockfileSha256: string | null };
  poll: PollOptions;
  /** The signals this run listens to; {@link runsBeforeStop} raises one that arrived since the last store operation. */
  interrupt?: Interrupt;
  /** How long a start waits for the app's readiness check: `update.readyTimeoutSeconds` of the environment. */
  readyTimeoutMs: number;
  /** The `signingKey` of the app's replication module, from `app.replicaSigningKey`: the snapshots this run places are signed with it and the generations it rebuilds must be. */
  replicaSigningKey?: string | undefined;
  /** The generations this run rebuilt with objects that carry no checksum; `--json` prints them as `uncheckedRebuilds`. */
  uncheckedRebuilds?: UncheckedRebuild[];
}

/** A replica generation rebuilt with objects that carry no checksum, as releases before 6.1 wrote them. */
export interface UncheckedRebuild {
  generation: string;
  /** The most snapshot and segments one rebuild of the generation applied without a checksum. */
  count: number;
}

/** Reports a rebuild that applied objects without a checksum: one warning per generation and run, and an entry in {@link OpsContext.uncheckedRebuilds}. */
export function reportUnchecked(ctx: Pick<OpsContext, "out" | "uncheckedRebuilds">, built: { generation: string; unverified: number }): void {
  if (built.unverified === 0) return;
  const known = ctx.uncheckedRebuilds?.find((entry) => entry.generation === built.generation);
  if (known !== undefined) {
    known.count = Math.max(known.count, built.unverified);
    return;
  }
  ctx.uncheckedRebuilds?.push({ generation: built.generation, count: built.unverified });
  ctx.out.warn(`generation ${built.generation} was rebuilt with at least ${built.unverified} object(s) that carry no checksum, as a release before 6.1 wrote them, so they were not checked`);
}

/** The replication runtime version a target reports, or null when it cannot tell. */
export function runtimeVersion(facts: TargetFacts): string | null {
  return facts.packages[REPLICATION_PACKAGE] ?? null;
}

/** Starts the app a failed step stopped; a start that fails is printed, with `hint` in place of its own when one is given, since the error of the step ends the command. */
export async function startAfterFailure(ctx: OpsContext, hint?: string): Promise<void> {
  await startTarget(ctx).catch((cause: unknown) => ctx.out.error(fixedText`starting the app again failed: ${messageOf(cause)}; the app may be down`, { ...notesOf(cause), ...(hint === undefined ? {} : { hint }) }));
}

/** The fix for an app that started but did not pass its readiness check in time. */
export const READY_HINT = fixedText`look for the reason in the log of the app; when its start only takes longer, raise update.readyTimeoutSeconds of the environment`;

async function startAgain(ctx: OpsContext, hint: string | undefined): Promise<void> {
  const now = await ctx.target.status().catch(() => null);
  if (now?.state === "started") {
    ctx.out.error("the stop failed and the app still runs");
    return;
  }
  ctx.out.error(now === null ? "the state of the app cannot be read after the stop; starting it again" : "the app was stopped; starting it again");
  await startAfterFailure(ctx, hint);
}

/**
 * Whether the target runs, so that a stop has to end it. It is read last before {@link stopTarget}: a signal that
 * arrived until then is raised as `Interrupted`, so a cancelled command stops nothing.
 */
export async function runsBeforeStop(ctx: OpsContext): Promise<boolean> {
  const before = await ctx.target.status();
  ctx.interrupt?.check();
  return before.state !== "stopped" || before.instances > 0;
}

/** Options of {@link stopTarget}. */
export interface StopOptions {
  /** What {@link runsBeforeStop} just returned, for a caller that names what a signal before the stop left as it was. */
  running?: boolean;
  /** The way out to show when the stop fails and the app does not start again. */
  restartHint?: string | undefined;
}

/**
 * Stops the target unless it is stopped and checks that it reports stopped with no running instance. When the stop
 * itself, that check or its journal entry fails, it starts a target it was asked to stop again unless the target
 * reports it still runs. A signal that arrived before the stop ends it before anything is stopped.
 */
export async function stopTarget(ctx: OpsContext, options: StopOptions = {}): Promise<{ stoppedAt: number; wasRunning: boolean }> {
  const wasRunning = options.running ?? (await runsBeforeStop(ctx));
  try {
    const stoppedAt = wasRunning ? (await ctx.target.stop()).stoppedAt : ctx.clock();
    const after = await ctx.target.status();
    if (after.state !== "stopped" || after.instances > 0) throw new OpsError(`the target reports ${after.state} with ${after.instances} instance(s) after the stop`, 1, "target");
    await ctx.journal.record("stop", "done", { stoppedAt, wasRunning });
    return { stoppedAt, wasRunning };
  } catch (error) {
    if (wasRunning) await startAgain(ctx, options.restartHint);
    throw error;
  }
}

/** Records a journal entry, reporting a failure to write it as a warning instead of failing the step it describes. */
export async function recordQuietly(ctx: OpsContext, step: string, state: "done" | "failed", data: Record<string, unknown>): Promise<void> {
  await ctx.journal.record(step, state, data).catch((cause: unknown) => ctx.out.warn(fixedText`the journal entry ${step}-${state} could not be written, so the journal of the run lacks it: ${messageOf(cause)}`, notesOf(cause)));
}

/** Starts the target and waits for its readiness check; `started` is called once the start resolved, before the wait. */
export async function startTarget(ctx: OpsContext, started?: () => void): Promise<void> {
  await ctx.target.start();
  started?.();
  const ready = await ctx.target.waitReady(ctx.readyTimeoutMs);
  await recordQuietly(ctx, "start", ready ? "done" : "failed", { ready });
  if (!ready) throw new OpsError(`the app did not become ready within ${Math.round(ctx.readyTimeoutMs / 1000)} s: its readiness check did not pass`, 1, "target", { hint: READY_HINT });
}
