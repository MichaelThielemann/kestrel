import { failureOf, startAfterFailure, type OpsContext } from "./context.ts";
import { OpsError } from "./errors.ts";
import { listGenerations } from "./replica.ts";

/** The target right before a stop, as {@link prepareStop} found it. */
export interface BeforeStop {
  /** Whether the stop has to end a running target; false when it is stopped already. */
  wasRunning: boolean;
  /** The generations whose seal the replica showed while the target ran, so that it says nothing about this stop. */
  sealedBefore: string[];
}

/**
 * Reads whether the target runs and, while it does, which seal the replica shows already: an app writes its seal when
 * it stops, so that one is from an earlier stop. Both go into the journal as the `started` record of the step `stop`, so
 * a later command knows them also when this process ends inside the stop. It comes last before {@link stopTarget}: a
 * signal that arrived until then is raised as `Interrupted`, so a cancelled command stops nothing.
 */
export async function prepareStop(ctx: OpsContext): Promise<BeforeStop> {
  const status = await ctx.target.status();
  const wasRunning = status.state !== "stopped" || status.instances > 0;
  const sealed = wasRunning
    ? (await listGenerations(ctx.app, ctx.env.app.replicaPrefix))
        .filter((g) => g.files["sealed.json"] !== undefined)
        .at(-1)
    : undefined;
  const before = { wasRunning, sealedBefore: sealed === undefined ? [] : [sealed.name] };
  await ctx.journal.record("stop", "started", before);
  ctx.interrupt?.check();
  return before;
}

/** Options of {@link stopTarget}. */
export interface StopOptions {
  /** What {@link prepareStop} just returned, for a caller that names what a signal before the stop left as it was. */
  before?: BeforeStop;
  /** The way out to show when the stop fails and the app does not start again. */
  restartHint?: string | undefined;
}

/** A stop as {@link stopTarget} ended it. */
export interface Stopped extends BeforeStop {
  stoppedAt: number;
}

async function startAgain(ctx: OpsContext, hint: string | undefined): Promise<void> {
  const now = await ctx.target.status().catch(() => null);
  if (now?.state === "started") {
    ctx.out.error("the stop failed and the app still runs");
    return;
  }
  ctx.out.error(
    now === null
      ? "the state of the app cannot be read after the stop; starting it again"
      : "the app was stopped; starting it again",
  );
  await startAfterFailure(ctx, hint);
}

/**
 * Stops the target unless it is stopped and checks that it reports stopped with no running instance. When the stop
 * itself, that check or its journal entry fails, it starts a target it was asked to stop again unless the target
 * reports it still runs. A signal that arrived before the stop ends it before anything is stopped.
 */
export async function stopTarget(ctx: OpsContext, options: StopOptions = {}): Promise<Stopped> {
  const before = options.before ?? (await prepareStop(ctx));
  const { wasRunning } = before;
  try {
    const stoppedAt = wasRunning ? (await ctx.target.stop()).stoppedAt : ctx.clock();
    const after = await ctx.target.status();
    if (after.state !== "stopped" || after.instances > 0)
      throw new OpsError(
        `the target reports ${after.state} with ${after.instances} instance(s) after the stop`,
        1,
        "target",
      );
    await ctx.journal.record("stop", "done", { stoppedAt, ...before });
    return { stoppedAt, ...before };
  } catch (caught) {
    const error = await failureOf(ctx, caught);
    if (wasRunning) await startAgain(ctx, options.restartHint);
    throw error;
  }
}
