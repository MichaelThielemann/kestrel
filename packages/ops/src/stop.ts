import { startAfterFailure, type OpsContext } from "./context.ts";
import { OpsError } from "./errors.ts";
import { listGenerations } from "./replica.ts";

/** The target right before a stop, as {@link readBeforeStop} found it. */
export interface BeforeStop {
  /** Whether the target runs, so that a stop has to end it. */
  running: boolean;
  /** The generation whose seal the replica showed while the target ran, null when it showed none or the target was stopped. */
  sealed: string | null;
}

/**
 * Reads whether the target runs and, while it does, which seal the replica shows already: an app writes its seal when
 * it stops, so that one is from an earlier stop. It is read last before {@link stopTarget}: a signal that arrived until
 * then is raised as `Interrupted`, so a cancelled command stops nothing.
 */
export async function readBeforeStop(ctx: OpsContext): Promise<BeforeStop> {
  const status = await ctx.target.status();
  const running = status.state !== "stopped" || status.instances > 0;
  const sealed = running ? (await listGenerations(ctx.app, ctx.env.app.replicaPrefix)).filter((g) => g.files["sealed.json"] !== undefined).at(-1) : undefined;
  ctx.interrupt?.check();
  return { running, sealed: sealed?.name ?? null };
}

/** Options of {@link stopTarget}. */
export interface StopOptions {
  /** What {@link readBeforeStop} just returned, for a caller that names what a signal before the stop left as it was. */
  before?: BeforeStop;
  /** The way out to show when the stop fails and the app does not start again. */
  restartHint?: string | undefined;
}

/** A stop as {@link stopTarget} ended it. */
export interface Stopped {
  stoppedAt: number;
  /** Whether the stop ended a running target; false when it was stopped already. */
  wasRunning: boolean;
  /** The generations whose seal was there before this stop ended a running target, so that it says nothing about this stop. */
  sealedBefore: string[];
}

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
 * Stops the target unless it is stopped and checks that it reports stopped with no running instance. When the stop
 * itself, that check or its journal entry fails, it starts a target it was asked to stop again unless the target
 * reports it still runs. A signal that arrived before the stop ends it before anything is stopped.
 */
export async function stopTarget(ctx: OpsContext, options: StopOptions = {}): Promise<Stopped> {
  const { running: wasRunning, sealed } = options.before ?? (await readBeforeStop(ctx));
  try {
    const stoppedAt = wasRunning ? (await ctx.target.stop()).stoppedAt : ctx.clock();
    const after = await ctx.target.status();
    if (after.state !== "stopped" || after.instances > 0) throw new OpsError(`the target reports ${after.state} with ${after.instances} instance(s) after the stop`, 1, "target");
    const sealedBefore = sealed === null ? [] : [sealed];
    await ctx.journal.record("stop", "done", { stoppedAt, wasRunning, sealedBefore });
    return { stoppedAt, wasRunning, sealedBefore };
  } catch (error) {
    if (wasRunning) await startAgain(ctx, options.restartHint);
    throw error;
  }
}
